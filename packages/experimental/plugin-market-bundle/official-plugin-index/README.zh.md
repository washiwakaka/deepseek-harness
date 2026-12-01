# DeepSeek Harness 官方插件索引

[English](README.md) | 中文

本目录包含 DeepSeek Harness 的官方插件索引文件。

## 使用方式

### 自动加载（推荐）

启用 **Custom Plugin Indexes**（自定义插件索引）插件后，官方索引会自动加载：

1. 打开 **设置** → **插件**
2. 在 **实验性插件** 下启用 **Custom Plugin Indexes**
3. 切换到 **发现** 页面，即可浏览官方插件

### 手动添加

如果需要手动添加官方索引，可以在 **发现** 页面点击 **添加索引**，输入以下 URL：

```
https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/packages/experimental/plugin-market-bundle/official-plugin-index/index.json
```

## 索引格式

索引文件遵循 [MarketIndex](../../../util/plugin-market-index/src/types.ts) 格式规范：

- `format`: 索引格式版本（当前为 `1`）
- `title`: 索引标题（支持多语言）
- `description`: 索引描述
- `metadata`: 分类和标签定义
- `plugins`: 插件列表

## 包含的插件

官方索引包含以下插件：

### 生产力

- **协作房间** - 多用户协作房间，支持 AI 分支发布和访问控制
- **会话搜索** - 跨会话内容全文搜索
- **终端** - 集成终端用于命令执行
- **实时共享** - 与远程查看者实时共享会话
- **工作树工具** - Agent 的 Git 工作树管理工具

### 用户界面

- **语音输入** - 会话语音转文字输入
- **朗读** - 助手回复文字转语音
- **时间线** - 会话事件可视化时间线
- **徽章技能** - Agent 的自定义技能徽章
- **会话标题** - AI 生成的会话标题

### 集成

- **DeepSeek Chat 导入** - 从 DeepSeek Chat 导出文件导入对话
- **Office 框架转发** - 在框架中渲染和编辑 Office 文档

### 实验性

- **思维链翻译** - 翻译思维链推理过程
- **自动审查** - Agent 输出的自动代码审查
- **会话检查器** - 调试和检查会话内部状态
- **锻造** - 高级 Agent 组合和工作流
- **Ralph** - 实验性 Agent 增强包

## 更新索引

索引文件会随着新插件的发布而更新。如果需要获取最新的索引，可以：

1. 在 **发现** 页面点击刷新按钮
2. 或重新添加索引 URL

## 贡献插件

如果你想将自己的插件添加到官方索引，请提交 Pull Request 修改 `index.json` 文件。
