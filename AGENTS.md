# 协作约定

1. 使用中文简洁沟通。功能修改完成并形成独立、可审阅的结果时主动 Git 提交，提交信息使用中文及 `feat:`、`fix:`、`refactor:` 或 `chore:` 前缀。
2. 提交仅包含当前任务的相关修改，保留其他人的未提交内容。禁止提交凭证、本地工作区快照、依赖目录或构建产物。
3. 用户负责实际 DBX 界面和数据库验证。除非用户重新要求，不运行测试；可以进行必要的语法检查和构建。
4. 每次插件修改完成后，都打一个新版本的安装包并提供给用户测试。版本号同步修改 `manifest.json` 和 `backend/main.go`；打包前运行界面构建。
5. 工具箱外壳位于 `ui/index.template.html`、`ui/app.js`、`ui/style.css`；应用注册表是 `ui/tools/registry.js`。工具源文件分别放在 `ui/tools/<tool-id>/` 和 `backend/tools/<package>/`，新增工具按 README 注册独立入口与接口前缀。通过 `npm run build-ui` 生成 `ui/index.html`。Go 修改后执行 `gofmt`。
