package schemadiff

import (
	"strings"
	"testing"
)

func TestCompareSchema(t *testing.T) {
	const base = "CREATE TABLE `user` (`id` int NOT NULL, `name` varchar(32) NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB;"
	withIndex := strings.Replace(base, "PRIMARY KEY (`id`)", "PRIMARY KEY (`id`), KEY `idx_name` (`name`)", 1)
	const withoutName = "CREATE TABLE `user` (`id` int NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB;"
	tests := []struct {
		name, current, desired, contains         string
		statements, skipped                      int
		wantError, enableDropColumn, enableDrops bool
	}{
		{name: "无差异", current: base, desired: base},
		{name: "新增字段", current: base, desired: strings.Replace(base, "PRIMARY KEY", "`age` int NOT NULL DEFAULT 0, PRIMARY KEY", 1), contains: "ADD COLUMN `age`", statements: 1},
		{name: "字段重命名", current: base, desired: strings.Replace(base, "`name` varchar(32) NOT NULL,", "`nickname` varchar(32) NOT NULL, -- @renamed from=name\n", 1), contains: "CHANGE COLUMN `name` `nickname`", statements: 1},
		{name: "跳过删表", current: base + "\nCREATE TABLE `old` (`id` int);", desired: base, contains: "-- Skipped: DROP TABLE `old`", skipped: 1},
		{name: "默认注释删除字段", current: base, desired: withoutName, contains: "-- Skipped: ALTER TABLE `user` DROP COLUMN `name`", skipped: 1},
		{name: "兼容仅开启删除字段的旧请求", current: base + "\nCREATE TABLE `old` (`id` int);", desired: withoutName, contains: "\nALTER TABLE `user` DROP COLUMN `name`;\n", statements: 1, skipped: 1, enableDropColumn: true},
		{name: "开启后生成删表和删字段语句", current: base + "\nCREATE TABLE `old` (`id` int);", desired: withoutName, contains: "\nDROP TABLE `old`;\n", statements: 2, enableDrops: true},
		{name: "默认注释删除索引", current: withIndex, desired: base, contains: "-- Skipped: ALTER TABLE `user` DROP INDEX `idx_name`", skipped: 1},
		{name: "开启后生成删除索引语句", current: withIndex, desired: base, contains: "\nALTER TABLE `user` DROP INDEX `idx_name`;\n", statements: 1, enableDrops: true},
		{name: "空目标", current: base, desired: "", wantError: true},
		{name: "非法目标", current: base, desired: "CREATE TABLE (", wantError: true},
		{name: "没有建表语句", current: base, desired: "SET NAMES utf8mb4;", wantError: true},
		{name: "拒绝视图", current: base, desired: base + "\nCREATE VIEW v AS SELECT * FROM user;", wantError: true},
		{name: "兼容表字符集", current: "CREATE TABLE `t` (\n`id` int\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;", desired: "CREATE TABLE `t` (\n`id` int\n) ENGINE=InnoDB CHARACTER SET = utf8mb4;"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result, err := compareSchema(diffRequest{Database: "test-db", CurrentSQL: tc.current, DesiredSQL: tc.desired, EnableDropColumn: tc.enableDropColumn, EnableDrops: tc.enableDrops})
			if tc.wantError {
				if err == nil {
					t.Fatal("预期返回错误")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if result.Statements != tc.statements || result.Skipped != tc.skipped || !strings.Contains(result.SQL, tc.contains) {
				t.Fatalf("结果不符合预期: %+v", result)
			}
		})
	}
}

func TestInvalidInputs(t *testing.T) {
	for _, request := range []diffRequest{
		{Database: "", DesiredSQL: "CREATE TABLE t (id int);"},
		{Database: "bad\nname", DesiredSQL: "CREATE TABLE t (id int);"},
		{Database: "db", DesiredSQL: strings.Repeat("x", maxSchemaBytes+1)},
		{Database: "db", DesiredSQL: "CREATE TABLE t (id int);", LowerCaseTableNames: 3},
	} {
		if _, err := compareSchema(request); err == nil {
			t.Fatalf("预期返回错误: %+v", request)
		}
	}
}
