//go:build !windows

package schemadiff

import "fmt"

func pickSourceDirectory() (string, error) {
	return "", fmt.Errorf("当前平台暂不支持本地目录关联")
}

func pickSourceFiles() ([]string, error) {
	return nil, fmt.Errorf("当前平台暂不支持本地文件关联")
}
