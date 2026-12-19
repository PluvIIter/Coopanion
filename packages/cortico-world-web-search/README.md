<!-- Owner: src/index.ts -->

# cortico-world-web-search

Cortico World extension providing live web search (`gemini_google`, `deepseek_search`, `tavily`, `bocha`, `searxng`) and SSRF-protected webpage reading (`web_fetch`).

## Tools

| Tool | Tags | Description |
|---|---|---|
| `web_search` | `read` | Search the live web and return a concise summary with source URLs. |
| `web_fetch` | `read` | Fetch and summarize a public HTTP(S) webpage, blocking private/loopback addresses and DNS rebinding across redirect hops. |

## Persistence & Secrets

Settings are persisted to `<deployDir>/plugins/web-search.json`. API keys are stored in `<deployDir>/.env.companion` (mode 0600 on POSIX), never in JSON config files. In standalone Cortico deployments, `<deployDir>` resolves from `WorldContext.botDir`.
