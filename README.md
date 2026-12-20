# MIAO

Agent 驱动的静态应用工作台。

MIAO 只负责展示。外部 Agent（Codex、Pi、Claude Code 等）或维护者读取业务资料、生成或更新 HTML，然后通过 Git 发布。没有数据库、后端、API、内置 Agent、构建工具或 JavaScript 运行时。

## 开始使用

直接打开 `index.html`，或使用任意静态文件服务器：

```sh
python3 -m http.server 8080
```

访问 http://localhost:8080。部署时将仓库中的 `index.html`、`assets/`、`apps/` 作为静态站点文件发布，支持子路径部署。

## 应用

- `apps/dashboard/`：经营看板（演示数据）
- `apps/projects/`：项目进度（示例）
- `apps/knowledge/`：知识中心

每个应用都是独立 HTML 页面。工作台与应用导航是普通链接，不依赖脚本或动态注册。
新增应用时，在 `apps/` 下创建目录，并同步更新工作台及相关页面导航。

详细维护与部署规则见 [docs/OPERATIONS.md](docs/OPERATIONS.md)。上一代 PocketBase 应用完整保留于 [legacy/pocketbase](https://github.com/tans/miao/tree/legacy/pocketbase)。

Apache-2.0; see [LICENSE](LICENSE) and [TRADEMARKS.md](TRADEMARKS.md).
