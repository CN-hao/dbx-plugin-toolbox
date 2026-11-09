package schemadiff

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	git "github.com/go-git/go-git/v5"
	"github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/filemode"
	"github.com/go-git/go-git/v5/plumbing/object"
)

func fetchGitSource(source sourceConfig, all bool) error {
	repository, _, err := sourceRepository(source)
	if errors.Is(err, git.ErrRepositoryNotExists) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("无法定位 Git 仓库，请检查关联路径")
	}
	remotes, err := repository.Remotes()
	if err != nil {
		return fmt.Errorf("无法读取 Git 远程配置")
	}
	if !all && !plumbing.ReferenceName(source.Branch).IsRemote() {
		return nil
	}
	matched := false
	for _, remote := range remotes {
		name := remote.Config().Name
		options := &git.FetchOptions{RemoteName: name, Tags: git.NoTags}
		if all {
			options.RefSpecs = []config.RefSpec{config.RefSpec("+refs/heads/*:refs/remotes/" + name + "/*")}
		} else {
			prefix := "refs/remotes/" + name + "/"
			if !strings.HasPrefix(source.Branch, prefix) {
				continue
			}
			branch := strings.TrimPrefix(source.Branch, prefix)
			options.RefSpecs = []config.RefSpec{config.RefSpec("+refs/heads/" + branch + ":" + source.Branch)}
		}
		matched = true
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		err = repository.FetchContext(ctx, options)
		cancel()
		if err != nil && !errors.Is(err, git.NoErrAlreadyUpToDate) {
			return fmt.Errorf("获取远程分支失败，请检查网络、远程仓库和认证配置")
		}
	}
	if !all && !matched {
		return fmt.Errorf("所选分支的远程仓库不存在，请检查 Git 远程配置")
	}
	return nil
}

type gitSourceBranch struct {
	Name string `json:"name"`
	Ref  string `json:"ref"`
}
type gitSourceInfo struct {
	Available bool              `json:"available"`
	Current   string            `json:"current"`
	Selected  string            `json:"selected"`
	Branches  []gitSourceBranch `json:"branches"`
	Reason    string            `json:"reason,omitempty"`
}

func sourceRepository(source sourceConfig) (*git.Repository, string, error) {
	paths := []string{source.Root}
	if len(source.Files) > 0 {
		paths = source.Files
	}
	var result *git.Repository
	var root string
	for _, path := range paths {
		if len(source.Files) > 0 {
			path = filepath.Dir(path)
		}
		// 指定分支可能包含本地当前分支不存在的目录，从最近存在的父目录定位仓库。
		for {
			_, err := os.Stat(path)
			if err == nil {
				break
			}
			if !os.IsNotExist(err) {
				return nil, "", err
			}
			parent := filepath.Dir(path)
			if parent == path {
				return nil, "", git.ErrRepositoryNotExists
			}
			path = parent
		}
		repository, err := git.PlainOpenWithOptions(path, &git.PlainOpenOptions{DetectDotGit: true, EnableDotGitCommonDir: true})
		if err != nil {
			return nil, "", err
		}
		worktree, err := repository.Worktree()
		if err != nil {
			return nil, "", err
		}
		found, err := filepath.Abs(worktree.Filesystem.Root())
		if err != nil {
			return nil, "", err
		}
		if result != nil && !strings.EqualFold(root, found) {
			return nil, "", fmt.Errorf("所选文件不属于同一 Git 工作目录")
		}
		result, root = repository, found
	}
	return result, root, nil
}

func sourceGitInfo(source sourceConfig) (gitSourceInfo, error) {
	info := gitSourceInfo{Selected: source.Branch, Branches: []gitSourceBranch{}}
	repository, _, err := sourceRepository(source)
	if err != nil {
		if errors.Is(err, git.ErrRepositoryNotExists) {
			return info, nil
		}
		info.Reason = err.Error()
		return info, nil
	}
	info.Available = true
	head, err := repository.Head()
	if err == nil {
		if head.Name().IsBranch() {
			info.Current = head.Name().Short()
		} else {
			info.Current = head.Hash().String()[:8]
		}
	} else if !errors.Is(err, plumbing.ErrReferenceNotFound) {
		return info, err
	}
	refs, err := repository.References()
	if err != nil {
		return info, err
	}
	defer refs.Close()
	err = refs.ForEach(func(ref *plumbing.Reference) error {
		if ref.Type() != plumbing.HashReference || (!ref.Name().IsBranch() && !ref.Name().IsRemote()) || strings.HasSuffix(ref.Name().String(), "/HEAD") {
			return nil
		}
		name := ref.Name().Short()
		if ref.Name().IsRemote() {
			name += "（远程引用）"
		}
		info.Branches = append(info.Branches, gitSourceBranch{Name: name, Ref: ref.Name().String()})
		return nil
	})
	sort.Slice(info.Branches, func(i, j int) bool { return info.Branches[i].Ref < info.Branches[j].Ref })
	return info, err
}

func gitSourceTree(source sourceConfig, commitID string) (*object.Tree, string, string, error) {
	repository, root, err := sourceRepository(source)
	if err != nil {
		return nil, "", "", err
	}
	var hash plumbing.Hash
	if commitID == "" {
		ref, err := repository.Reference(plumbing.ReferenceName(source.Branch), true)
		if err != nil {
			return nil, "", "", fmt.Errorf("读取分支不可用，请重新选择: %w", err)
		}
		hash = ref.Hash()
	} else {
		if !plumbing.IsHash(commitID) {
			return nil, "", "", fmt.Errorf("Git 提交标识无效")
		}
		hash = plumbing.NewHash(commitID)
	}
	commit, err := repository.CommitObject(hash)
	if err != nil {
		return nil, "", "", err
	}
	tree, err := commit.Tree()
	return tree, root, hash.String(), err
}

func listGitSource(source sourceConfig) (any, error) {
	tree, root, commit, err := gitSourceTree(source, "")
	if err != nil {
		return nil, err
	}
	files := []map[string]any{}
	var total int64
	add := func(file *object.File, path, absolute string) error {
		if file.Mode != filemode.Regular && file.Mode != filemode.Executable {
			return nil
		}
		if !strings.EqualFold(filepath.Ext(path), ".sql") {
			return nil
		}
		if file.Size > maxSchemaBytes {
			return fmt.Errorf("分支中的 SQL 超过 3 MiB: %s", path)
		}
		total += file.Size
		if len(files) >= 1000 || total > 48*1024*1024 {
			return fmt.Errorf("分支 SQL 最多 1000 个，总大小不超过 48 MiB")
		}
		files = append(files, map[string]any{"path": path, "absolutePath": absolute, "size": file.Size, "modified": file.Hash.String()})
		return nil
	}
	if len(source.Files) > 0 {
		for _, absolute := range source.Files {
			relative, err := filepath.Rel(root, absolute)
			if err != nil || !filepath.IsLocal(relative) {
				return nil, fmt.Errorf("文件不在 Git 工作目录内")
			}
			file, err := tree.File(filepath.ToSlash(relative))
			if errors.Is(err, object.ErrFileNotFound) {
				files = append(files, map[string]any{"path": filepath.ToSlash(absolute), "absolutePath": absolute, "missing": true})
				continue
			}
			if err != nil {
				return nil, err
			}
			if err := add(file, filepath.ToSlash(absolute), absolute); err != nil {
				return nil, err
			}
		}
	} else {
		relative, err := filepath.Rel(root, source.Root)
		if err != nil || (relative != "." && !filepath.IsLocal(relative)) {
			return nil, fmt.Errorf("目录不在 Git 工作目录内")
		}
		if relative != "." {
			tree, err = tree.Tree(filepath.ToSlash(relative))
			if errors.Is(err, object.ErrDirectoryNotFound) {
				return map[string]any{"root": source.Root, "files": files, "commit": commit, "branch": source.Branch}, nil
			}
			if err != nil {
				return nil, err
			}
		}
		iter := tree.Files()
		defer iter.Close()
		err = iter.ForEach(func(file *object.File) error {
			return add(file, file.Name, filepath.Join(source.Root, filepath.FromSlash(file.Name)))
		})
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{"root": source.Root, "files": files, "commit": commit, "branch": source.Branch}, nil
}

func readGitSource(source sourceConfig, path, commit, blob string, offset, size int64) (any, error) {
	if offset < 0 || size < 0 || size > maxSchemaBytes || offset > size || !strings.EqualFold(filepath.Ext(path), ".sql") || commit == "" {
		return nil, fmt.Errorf("分支文件读取参数无效")
	}
	var absolute string
	if len(source.Files) > 0 {
		for _, selected := range source.Files {
			if filepath.ToSlash(selected) == path {
				absolute = selected
				break
			}
		}
		if absolute == "" {
			return nil, fmt.Errorf("文件不在关联列表内")
		}
	} else {
		if !filepath.IsLocal(filepath.FromSlash(path)) {
			return nil, fmt.Errorf("分支路径无效")
		}
		absolute = filepath.Join(source.Root, filepath.FromSlash(path))
	}
	tree, root, _, err := gitSourceTree(source, commit)
	if err != nil {
		return nil, err
	}
	relative, err := filepath.Rel(root, absolute)
	if err != nil || !filepath.IsLocal(relative) {
		return nil, fmt.Errorf("分支文件超出关联范围")
	}
	file, err := tree.File(filepath.ToSlash(relative))
	if err != nil {
		return nil, err
	}
	if (file.Mode != filemode.Regular && file.Mode != filemode.Executable) || file.Size != size || file.Hash.String() != blob {
		return nil, fmt.Errorf("分支文件标识无效，请刷新")
	}
	reader, err := file.Reader()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	if _, err := io.CopyN(io.Discard, reader, offset); err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(reader, workspaceChunk))
	if err != nil {
		return nil, err
	}
	return map[string]any{"data": base64.StdEncoding.EncodeToString(data), "eof": offset+int64(len(data)) == size}, nil
}
