package schemadiff

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/sqldef/sqldef/v3/database"
	"github.com/sqldef/sqldef/v3/parser"
	"github.com/sqldef/sqldef/v3/schema"
	dbxpluginsdk "github.com/t8y2/dbx/plugins/sdk/go/dbx-plugin-sdk"
)

const maxSchemaBytes = 3 * 1024 * 1024

var tableCharset = regexp.MustCompile(`(?im)^(\s*\)\s*ENGINE\s*=\s*\w+\s+)CHARACTER\s+SET\s*=`)

// sqldef quotes MySQL identifiers and emits one action per ALTER TABLE with BulkAlter off.
var dropColumnDDL = regexp.MustCompile("^ALTER TABLE `(?:[^`]|``)+` DROP COLUMN `(?:[^`]|``)+`$")
var dropTableDDL = regexp.MustCompile("^DROP TABLE `(?:[^`]|``)+`$")

type diffRequest struct {
	Database            string `json:"database"`
	DesiredSQL          string `json:"desiredSql"`
	CurrentSQL          string `json:"currentSql"`
	LowerCaseTableNames int    `json:"lowerCaseTableNames"`
	EnableDropColumn    bool   `json:"enableDropColumn"`
	EnableDrops         bool   `json:"enableDrops"`
}

type diffResponse struct {
	SQL        string `json:"sql"`
	Statements int    `json:"statements"`
	Skipped    int    `json:"skipped"`
}

type Handler struct{ workspaces workspaceStore }

func (p *Handler) Handle(_ dbxpluginsdk.RequestContext, method string, params json.RawMessage, _ *dbxpluginsdk.Emitter) (any, *dbxpluginsdk.PluginError) {
	if strings.HasPrefix(method, "source/") {
		result, err := handleSource(method, params)
		if err != nil {
			return nil, dbxpluginsdk.NewError(-32000, err.Error())
		}
		return result, nil
	}
	if strings.HasPrefix(method, "workspace/") {
		result, err := p.workspaces.handle(method, params)
		if err != nil {
			return nil, dbxpluginsdk.NewError(-32000, err.Error())
		}
		return result, nil
	}
	if method != "schema/diff" {
		return nil, dbxpluginsdk.MethodNotFound(method)
	}
	var request diffRequest
	if err := json.Unmarshal(params, &request); err != nil {
		return nil, dbxpluginsdk.NewError(-32602, "请求参数无效")
	}
	result, err := compareSchema(request)
	if err != nil {
		return nil, dbxpluginsdk.NewError(-32000, err.Error())
	}
	return result, nil
}

func compareSchema(request diffRequest) (diffResponse, error) {
	if strings.TrimSpace(request.Database) == "" || strings.ContainsAny(request.Database, "\x00\r\n") {
		return diffResponse{}, fmt.Errorf("数据库名称无效")
	}
	if strings.TrimSpace(request.DesiredSQL) == "" {
		return diffResponse{}, fmt.Errorf("目标 SQL 不能为空")
	}
	if len(request.DesiredSQL)+len(request.CurrentSQL) > maxSchemaBytes {
		return diffResponse{}, fmt.Errorf("结构 SQL 总大小超过 3 MiB，原型暂不支持")
	}
	if request.LowerCaseTableNames < 0 || request.LowerCaseTableNames > 2 {
		return diffResponse{}, fmt.Errorf("MySQL lower_case_table_names 无效")
	}
	// 将 mysqldef 不支持的表级字符集写法转换为等价写法。
	desired := tableCharset.ReplaceAllString(request.DesiredSQL, "${1}DEFAULT CHARSET =")
	sqlParser := database.NewParser(parser.ParserModeMysql)
	objects, err := schema.ParseDDLs(schema.GeneratorModeMysql, sqlParser, desired, request.Database)
	if err != nil {
		return diffResponse{}, fmt.Errorf("解析目标 SQL 失败: %w", err)
	}
	tables := 0
	for _, object := range objects {
		switch object.(type) {
		case *schema.CreateTable:
			tables++
		case *schema.CreateIndex, *schema.AddIndex:
		default:
			return diffResponse{}, fmt.Errorf("原型仅支持表和索引，目标 SQL 包含其他数据库对象")
		}
	}
	if tables == 0 {
		return diffResponse{}, fmt.Errorf("目标 SQL 中没有可识别的建表语句")
	}
	config := database.GeneratorConfig{LegacyIgnoreQuotes: true, MysqlLowerCaseTableNames: request.LowerCaseTableNames}
	ddls, err := schema.GenerateIdempotentDDLs(schema.GeneratorModeMysql, sqlParser, desired, request.CurrentSQL, config, request.Database)
	if err != nil {
		return diffResponse{}, fmt.Errorf("生成差异失败: %w", err)
	}
	result := diffResponse{}
	if len(ddls) == 0 {
		return result, nil
	}
	var output strings.Builder
	output.WriteString("-- 自动生成的结构差异，仅供人工审核。\nUSE `")
	output.WriteString(strings.ReplaceAll(request.Database, "`", "``"))
	output.WriteString("`;\n\n")
	for _, ddl := range ddls {
		if request.EnableDrops || request.EnableDropColumn {
			if code, ok := strings.CutPrefix(ddl, "-- Skipped: "); ok {
				code = strings.ReplaceAll(code, "\n-- ", "\n")
				if dropColumnDDL.MatchString(code) || (request.EnableDrops && dropTableDDL.MatchString(code)) {
					ddl = code
				}
			}
		}
		if strings.HasPrefix(strings.TrimSpace(ddl), "-- Skipped:") {
			result.Skipped++
			output.WriteString(ddl)
			output.WriteString("\n")
			continue
		}
		result.Statements++
		output.WriteString(strings.TrimRight(ddl, ";\n\r "))
		output.WriteString(";\n")
	}
	result.SQL = output.String()
	return result, nil
}
