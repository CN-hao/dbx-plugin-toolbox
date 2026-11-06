package schemadiff

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

const workspaceLimit = 64 * 1024 * 1024
const workspaceChunk = 128 * 1024

type workspaceUpload struct {
	connection string
	path       string
	size       int64
	written    int64
}

type workspaceStore struct {
	mu      sync.Mutex
	dir     string
	uploads map[string]*workspaceUpload
}

func (s *workspaceStore) handle(method string, params json.RawMessage) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var request struct {
		ConnectionID  string   `json:"connectionId"`
		UploadID      string   `json:"uploadId"`
		Offset        int64    `json:"offset"`
		Size          int64    `json:"size"`
		Data          string   `json:"data"`
		ConnectionIDs []string `json:"connectionIds"`
		Revision      string   `json:"revision"`
	}
	if err := json.Unmarshal(params, &request); err != nil || (method != "workspace/prune" && (request.ConnectionID == "" || len(request.ConnectionID) > 1024)) {
		return nil, fmt.Errorf("工作区参数无效")
	}
	if s.dir == "" {
		root, err := dbxpluginsdk.EnsureDataDir()
		if err != nil {
			return nil, fmt.Errorf("无法打开插件数据目录: %w", err)
		}
		dir := filepath.Join(root, "workspaces")
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return nil, err
		}
		// 上次进程中断留下的临时文件不属于已保存快照。
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasPrefix(entry.Name(), ".pending-") {
				if err := os.Remove(filepath.Join(dir, entry.Name())); err != nil {
					return nil, err
				}
			}
		}
		s.dir, s.uploads = dir, make(map[string]*workspaceUpload)
	}
	if method == "workspace/prune" {
		if request.ConnectionIDs == nil {
			return nil, fmt.Errorf("缺少完整连接列表")
		}
		keep := make(map[string]bool)
		ids := make(map[string]bool)
		for _, id := range request.ConnectionIDs {
			if id == "" || len(id) > 1024 {
				return nil, fmt.Errorf("连接列表无效")
			}
			hash := sha256.Sum256([]byte(id))
			keep[hex.EncodeToString(hash[:])+".json"] = true
			ids[id] = true
		}
		entries, err := os.ReadDir(s.dir)
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			name := entry.Name()
			base := strings.TrimSuffix(strings.TrimSuffix(name, ".json"), ".source")
			if entry.IsDir() || !strings.HasSuffix(name, ".json") || len(base) != 64 || keep[base+".json"] {
				continue
			}
			if _, err := hex.DecodeString(base); err != nil {
				continue
			}
			if err := os.Remove(filepath.Join(s.dir, name)); err != nil {
				return nil, err
			}
		}
		for id, upload := range s.uploads {
			if !ids[upload.connection] {
				if err := os.Remove(upload.path); err != nil && !os.IsNotExist(err) {
					return nil, err
				}
				delete(s.uploads, id)
			}
		}
		return true, nil
	}
	hash := sha256.Sum256([]byte(request.ConnectionID))
	path := filepath.Join(s.dir, hex.EncodeToString(hash[:])+".json")
	switch method {
	case "workspace/read":
		if request.Offset < 0 {
			return nil, fmt.Errorf("读取位置无效")
		}
		file, err := os.Open(path)
		if os.IsNotExist(err) {
			return map[string]any{"exists": false}, nil
		}
		if err != nil {
			return nil, err
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return nil, err
		}
		if info.Size() > workspaceLimit || request.Offset > info.Size() {
			return nil, fmt.Errorf("工作区快照大小或读取位置无效")
		}
		revision := fmt.Sprintf("%d-%d", info.ModTime().UnixNano(), info.Size())
		if request.Revision != "" && request.Revision != revision {
			return nil, fmt.Errorf("工作区快照在读取期间发生变化，请重试")
		}
		data := make([]byte, workspaceChunk)
		n, err := file.ReadAt(data, request.Offset)
		if err != nil && err != io.EOF {
			return nil, err
		}
		return map[string]any{"exists": true, "size": info.Size(), "revision": revision, "data": base64.StdEncoding.EncodeToString(data[:n]), "eof": request.Offset+int64(n) == info.Size()}, nil
	case "workspace/begin":
		if request.Size <= 0 || request.Size > workspaceLimit {
			return nil, fmt.Errorf("工作区快照不能超过 64 MiB")
		}
		// 每个连接最多保留一个待写入快照，旧快照仍保留到提交成功。
		for id, upload := range s.uploads {
			if upload.connection == request.ConnectionID {
				if err := os.Remove(upload.path); err != nil && !os.IsNotExist(err) {
					return nil, err
				}
				delete(s.uploads, id)
			}
		}
		token := make([]byte, 16)
		if _, err := rand.Read(token); err != nil {
			return nil, err
		}
		id := hex.EncodeToString(token)
		temp := filepath.Join(s.dir, ".pending-"+id)
		file, err := os.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		if err := file.Close(); err != nil {
			os.Remove(temp)
			return nil, err
		}
		s.uploads[id] = &workspaceUpload{connection: request.ConnectionID, path: temp, size: request.Size}
		return map[string]string{"uploadId": id}, nil
	case "workspace/write", "workspace/commit", "workspace/cancel":
		upload := s.uploads[request.UploadID]
		if upload == nil || upload.connection != request.ConnectionID {
			return nil, fmt.Errorf("工作区保存会话已失效")
		}
		if method == "workspace/cancel" {
			if err := os.Remove(upload.path); err != nil && !os.IsNotExist(err) {
				return nil, err
			}
			delete(s.uploads, request.UploadID)
			return true, nil
		}
		if method == "workspace/write" {
			if len(request.Data) > base64.StdEncoding.EncodedLen(workspaceChunk) {
				return nil, fmt.Errorf("工作区数据块过大")
			}
			data, err := base64.StdEncoding.DecodeString(request.Data)
			if err != nil || len(data) == 0 || request.Offset != upload.written || upload.written+int64(len(data)) > upload.size {
				return nil, fmt.Errorf("工作区数据块无效")
			}
			file, err := os.OpenFile(upload.path, os.O_WRONLY, 0600)
			if err != nil {
				return nil, err
			}
			n, writeErr := file.WriteAt(data, upload.written)
			closeErr := file.Close()
			if writeErr != nil {
				return nil, writeErr
			}
			if closeErr != nil {
				return nil, closeErr
			}
			if n != len(data) {
				return nil, io.ErrShortWrite
			}
			upload.written += int64(n)
			return true, nil
		}
		if upload.written != upload.size {
			return nil, fmt.Errorf("工作区数据尚未写入完整")
		}
		data, err := os.ReadFile(upload.path)
		if err != nil {
			return nil, err
		}
		if !json.Valid(data) {
			return nil, fmt.Errorf("工作区快照不是有效 JSON")
		}
		file, err := os.OpenFile(upload.path, os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		syncErr := file.Sync()
		closeErr := file.Close()
		if syncErr != nil {
			return nil, syncErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		if err := os.Rename(upload.path, path); err != nil {
			return nil, err
		}
		delete(s.uploads, request.UploadID)
		return true, nil
	default:
		return nil, fmt.Errorf("不支持的工作区操作")
	}
}
