package schemadiff

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLinkSourceByAbsolutePath(t *testing.T) {
	t.Setenv("DBX_PLUGIN_DATA_DIR", t.TempDir())
	dir := t.TempDir()
	file := filepath.Join(dir, "test schema.sql")
	if err := os.WriteFile(file, []byte("CREATE TABLE t (id int);"), 0600); err != nil {
		t.Fatal(err)
	}
	call := func(method string, paths ...string) (any, error) {
		params, err := json.Marshal(map[string]any{"connectionId": "conn", "paths": paths})
		if err != nil {
			t.Fatal(err)
		}
		return handleSource(method, params)
	}
	if runtime.GOOS != "windows" {
		result, err := call("source/pick-files")
		if flags, ok := result.(map[string]bool); err != nil || !ok || !flags["requiresPaths"] {
			t.Fatalf("path prompt: %v, %v", result, err)
		}
	}
	for _, selection := range []struct{ method, path, kind string }{
		{"source/pick-files", file, "files"},
		{"source/pick", dir, "directory"},
	} {
		result, err := call(selection.method, selection.path)
		if source, ok := result.(map[string]string); err != nil || !ok || source["kind"] != selection.kind {
			t.Fatalf("association: %v, %v", result, err)
		}
		if _, err := call(selection.method, "relative.sql"); err == nil {
			t.Fatal("accepted a relative path")
		}
		result, err = call("source/list")
		if listing, ok := result.(map[string]any); err != nil || !ok || len(listing["files"].([]map[string]any)) != 1 {
			t.Fatalf("refresh after invalid association: %v, %v", result, err)
		}
	}
}

func TestFileSourcesRejectSymlinks(t *testing.T) {
	t.Setenv("DBX_PLUGIN_DATA_DIR", t.TempDir())
	dir := t.TempDir()
	selected := filepath.Join(dir, "selected.sql")
	secret := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(secret, []byte("not SQL"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, selected); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	call := func(method string, params map[string]any) (any, error) {
		params["connectionId"] = "conn"
		data, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		return handleSource(method, data)
	}
	if _, err := call("source/pick-files", map[string]any{"paths": []string{selected}}); err == nil {
		t.Fatal("accepted a selected symlink")
	}
	if err := os.Remove(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(selected, []byte("CREATE TABLE t (id int);"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := call("source/pick-files", map[string]any{"paths": []string{selected}}); err != nil {
		t.Fatal(err)
	}
	result, err := call("source/list", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	entry := result.(map[string]any)["files"].([]map[string]any)[0]
	if err := os.Remove(selected); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, selected); err != nil {
		t.Fatal(err)
	}
	_, err = call("source/read", map[string]any{
		"path": entry["path"], "offset": 0, "size": entry["size"], "modified": entry["modified"],
	})
	if err == nil {
		t.Fatal("read accepted a file replaced with a symlink")
	}
}
