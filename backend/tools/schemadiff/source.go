package schemadiff

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

var sourceMutex sync.Mutex

type sourceConfig struct {
	Root   string   `json:"root"`
	Files  []string `json:"files,omitempty"`
	Branch string   `json:"branch,omitempty"`
}

func handleSource(method string, params json.RawMessage) (any, error) {
	sourceMutex.Lock()
	defer sourceMutex.Unlock()
	var request struct {
		ConnectionID string   `json:"connectionId"`
		Path         string   `json:"path"`
		Paths        []string `json:"paths"`
		Offset       int64    `json:"offset"`
		Size         int64    `json:"size"`
		Modified     string   `json:"modified"`
		Branch       string   `json:"branch"`
		Commit       string   `json:"commit"`
	}
	if err := json.Unmarshal(params, &request); err != nil || request.ConnectionID == "" || len(request.ConnectionID) > 1024 {
		return nil, fmt.Errorf("来源参数无效")
	}
	dataDir, err := dbxpluginsdk.EnsureDataDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(dataDir, "workspaces")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	hash := sha256.Sum256([]byte(request.ConnectionID))
	config := filepath.Join(dir, hex.EncodeToString(hash[:])+".source.json")
	if method == "source/unlink" {
		if err := os.Remove(config); err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		return true, nil
	}
	if method == "source/pick" || method == "source/pick-files" {
		paths := request.Paths
		if paths == nil && runtime.GOOS != "windows" {
			return map[string]bool{"requiresPaths": true}, nil
		}
		var source sourceConfig
		if method == "source/pick-files" {
			if paths == nil {
				paths, err = pickSourceFiles()
				if err != nil {
					return nil, err
				}
			}
			if len(paths) == 0 {
				return nil, nil
			}
			if len(paths) > 1000 {
				return nil, fmt.Errorf("最多关联 1000 个 SQL 文件")
			}
			names := make(map[string]bool)
			var total int64
			for _, path := range paths {
				if !filepath.IsAbs(path) {
					return nil, fmt.Errorf("请输入绝对路径: %s", path)
				}
				if !strings.EqualFold(filepath.Ext(path), ".sql") {
					return nil, fmt.Errorf("SQL 路径无效")
				}
				resolved, info, err := statSQLFile(filepath.Clean(path))
				if err != nil {
					return nil, err
				}
				name := resolved
				if runtime.GOOS == "windows" {
					name = strings.ToLower(name)
				}
				if names[name] {
					return nil, fmt.Errorf("文件类型无效或重复选择同一文件")
				}
				total += info.Size()
				if total > 48*1024*1024 {
					return nil, fmt.Errorf("关联文件总大小超过 48 MiB")
				}
				names[name] = true
				source.Files = append(source.Files, resolved)
			}
			source.Root = strings.Join(source.Files, "; ")
		} else {
			var path string
			if paths == nil {
				path, err = pickSourceDirectory()
				if err != nil {
					return nil, err
				}
			} else if len(paths) != 1 || !filepath.IsAbs(paths[0]) {
				return nil, fmt.Errorf("请输入一个目录的绝对路径")
			} else {
				path = paths[0]
			}
			if path == "" {
				return nil, nil
			}
			root, err := filepath.EvalSymlinks(path)
			if err != nil {
				return nil, err
			}
			info, err := os.Stat(root)
			if err != nil {
				return nil, err
			}
			if !info.IsDir() {
				return nil, fmt.Errorf("所选路径不是目录: %s", path)
			}
			source.Root = root
		}
		if err := saveSourceConfig(config, source); err != nil {
			return nil, err
		}
		kind := "directory"
		if len(source.Files) > 0 {
			kind = "files"
		}
		return map[string]string{"root": source.Root, "kind": kind}, nil
	}
	data, err := os.ReadFile(config)
	if err != nil {
		return nil, fmt.Errorf("本地来源关联不可用，请重新关联: %w", err)
	}
	var source sourceConfig
	if json.Unmarshal(data, &source) != nil {
		if json.Unmarshal(data, &source.Root) != nil {
			return nil, fmt.Errorf("本地来源配置无效")
		}
	}
	root := source.Root
	if len(source.Files) == 0 && !filepath.IsAbs(root) {
		return nil, fmt.Errorf("本地目录配置无效")
	}
	if method == "source/git" || method == "source/branch" {
		info, err := sourceGitInfo(source)
		if err != nil {
			return nil, err
		}
		if method == "source/branch" {
			if request.Branch != "" {
				found := false
				for _, branch := range info.Branches {
					if branch.Ref == request.Branch {
						found = true
						break
					}
				}
				if !info.Available || !found {
					return nil, fmt.Errorf("读取分支已不存在，请刷新分支列表")
				}
			}
			source.Branch = request.Branch
			if err := saveSourceConfig(config, source); err != nil {
				return nil, err
			}
			info.Selected = source.Branch
		}
		return info, nil
	}
	if source.Branch != "" {
		if method == "source/list" {
			return listGitSource(source)
		}
		if method == "source/read" {
			return readGitSource(source, request.Path, request.Commit, request.Modified, request.Offset, request.Size)
		}
	}
	if len(source.Files) > 0 && method == "source/list" {
		files := []map[string]any{}
		var total int64
		for _, path := range source.Files {
			_, info, err := statSQLFile(path)
			if os.IsNotExist(err) {
				files = append(files, map[string]any{"path": filepath.ToSlash(path), "absolutePath": filepath.Clean(path), "missing": true})
				continue
			}
			if err != nil {
				return nil, err
			}
			total += info.Size()
			if total > 48*1024*1024 {
				return nil, fmt.Errorf("关联文件总大小超过 48 MiB")
			}
			files = append(files, map[string]any{"path": filepath.ToSlash(path), "absolutePath": filepath.Clean(path), "size": info.Size(), "modified": fmt.Sprint(info.ModTime().UnixNano())})
		}
		return map[string]any{"root": root, "files": files}, nil
	}
	if method == "source/list" {
		files := []map[string]any{}
		var total int64
		err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if entry.Type()&os.ModeSymlink != 0 {
				return nil
			}
			if entry.IsDir() || !strings.EqualFold(filepath.Ext(path), ".sql") {
				return nil
			}
			info, err := entry.Info()
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return nil
			}
			if info.Size() > maxSchemaBytes {
				return fmt.Errorf("SQL 文件超过 3 MiB: %s", path)
			}
			total += info.Size()
			if len(files) >= 1000 || total > 48*1024*1024 {
				return fmt.Errorf("目录最多支持 1000 个 SQL 文件，总大小不超过 48 MiB")
			}
			relative, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			files = append(files, map[string]any{"path": filepath.ToSlash(relative), "absolutePath": filepath.Clean(path), "size": info.Size(), "modified": fmt.Sprint(info.ModTime().UnixNano())})
			return nil
		})
		if err != nil {
			return nil, fmt.Errorf("读取 SQL 目录失败: %w", err)
		}
		return map[string]any{"root": root, "files": files}, nil
	}
	if method != "source/read" {
		return nil, fmt.Errorf("不支持的来源操作")
	}
	if request.Offset < 0 || !strings.EqualFold(filepath.Ext(request.Path), ".sql") {
		return nil, fmt.Errorf("SQL 路径无效")
	}
	var path string
	if len(source.Files) > 0 {
		for _, selected := range source.Files {
			if request.Path == filepath.ToSlash(selected) {
				path = selected
				break
			}
		}
		if path == "" {
			return nil, fmt.Errorf("文件不在已关联列表中")
		}
	} else {
		if !filepath.IsLocal(filepath.FromSlash(request.Path)) {
			return nil, fmt.Errorf("SQL 路径无效")
		}
		path, err = filepath.EvalSymlinks(filepath.Join(root, filepath.FromSlash(request.Path)))
		if err != nil {
			return nil, err
		}
		relative, err := filepath.Rel(root, path)
		if err != nil || !filepath.IsLocal(relative) {
			return nil, fmt.Errorf("SQL 文件超出关联目录")
		}
	}
	path, before, err := statSQLFile(path)
	if err != nil {
		return nil, err
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(before, info) || !info.Mode().IsRegular() || info.Size() > maxSchemaBytes || info.Size() != request.Size || fmt.Sprint(info.ModTime().UnixNano()) != request.Modified || request.Offset > info.Size() {
		return nil, fmt.Errorf("SQL 文件已变化，请重新刷新")
	}
	buffer := make([]byte, workspaceChunk)
	n, err := file.ReadAt(buffer, request.Offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	return map[string]any{"data": base64.StdEncoding.EncodeToString(buffer[:n]), "eof": request.Offset+int64(n) == info.Size()}, nil
}

func statSQLFile(path string) (string, os.FileInfo, error) {
	if !filepath.IsAbs(path) || !strings.EqualFold(filepath.Ext(path), ".sql") {
		return "", nil, fmt.Errorf("SQL 路径无效")
	}
	original, err := os.Lstat(path)
	if err != nil {
		return "", nil, err
	}
	if original.Mode()&os.ModeSymlink != 0 {
		return "", nil, fmt.Errorf("不支持读取符号链接: %s", path)
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", nil, err
	}
	if !strings.EqualFold(filepath.Ext(resolved), ".sql") {
		return "", nil, fmt.Errorf("SQL 路径无效")
	}
	info, err := os.Lstat(resolved)
	if err != nil {
		return "", nil, err
	}
	if !os.SameFile(original, info) {
		return "", nil, fmt.Errorf("SQL 文件路径已变化，请重新关联")
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() > maxSchemaBytes {
		return "", nil, fmt.Errorf("文件无效或超过 3 MiB: %s", resolved)
	}
	return resolved, info, nil
}

func saveSourceConfig(path string, source sourceConfig) error {
	data, err := json.Marshal(source)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".pending-source-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}
