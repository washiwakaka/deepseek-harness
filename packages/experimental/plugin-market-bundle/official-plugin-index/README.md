# DeepSeek Harness official plugin index

English | [中文](README.zh.md)

This directory holds the DeepSeek Harness official plugin index file.

## Usage

### Automatic loading (recommended)

Once the **Custom Plugin Indexes** plugin is enabled, the official index loads automatically:

1. Open **Settings** → **Plugins**
2. Enable **Custom Plugin Indexes** under **Experimental plugins**
3. Switch to the **Discover** tab to browse the official plugins

### Manual addition

To add the official index manually, click **Add index** on the **Discover** tab and enter this URL:

```
https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/packages/experimental/plugin-market-bundle/official-plugin-index/index.json
```

## Index format

The index file follows the [MarketIndex](../../../util/plugin-market-index/src/types.ts) format:

- `format`: index format version (currently `1`)
- `title`: index title (localized)
- `description`: index description
- `metadata`: category and tag definitions
- `plugins`: the plugin list

## Included plugins

The official index contains these plugins:

### Productivity

- **Collaboration rooms** - Multi-user collaboration rooms with AI branch publishing and access control
- **Session search** - Full-text search across session content
- **Terminal** - Integrated terminal for command execution
- **Live sharing** - Share a session live with remote viewers
- **Worktree tools** - Git worktree management tools for the Agent

### User interface

- **Voice input** - Speech-to-text input for sessions
- **Read aloud** - Text-to-speech for assistant replies
- **Timeline** - Visual timeline of session events
- **Badge skills** - Custom skill badges for the Agent
- **Session titles** - AI-generated session titles

### Integrations

- **DeepSeek Chat import** - Import conversations from DeepSeek Chat export files
- **Office frame forwarding** - Render and edit Office documents in a frame

### Experimental

- **Chain-of-thought translation** - Translate chain-of-thought reasoning
- **Auto review** - Automatic code review of Agent output
- **Session inspector** - Debug and inspect session internals
- **Forge** - Advanced Agent composition and workflows
- **Ralph** - Experimental Agent enhancement bundle

## Updating the index

The index file updates as new plugins are released. To get the latest index:

1. Click the refresh button on the **Discover** tab
2. Or add the index URL again

## Contributing a plugin

To add your plugin to the official index, open a Pull Request that changes the `index.json` file.
