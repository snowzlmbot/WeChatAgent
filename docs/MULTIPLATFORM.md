# Multiplatform desktop

WeChatAgent keeps the existing Windows WeChat-Hook and foreground-input transports. The portable desktop builds add the Agent WeChat transport, which connects to a local or HTTPS Agent WeChat daemon over HTTP and server-sent events.

## Windows, macOS and Linux

The cross-platform release packages WeChatAgent's desktop console, project workspace, the platform's Node runtime, and the matching official `@agent-wechat/cli` `wx` binary. First launch creates a separate user-data directory and prepares a local daemon. The Windows build is a portable ZIP; macOS uses an ARM64 ZIP; Linux uses an AppImage.

1. Extract or install the desktop build and launch WeChatAgent.
2. Open **首次配置** or **设置 → 连接设置**. Portable installs start with Agent WeChat HTTP/SSE selected and `http://127.0.0.1:6174` as the local daemon address.
3. Start the service. The desktop app prepares the daemon, creates its local owner token and starts the message bridge.
4. Start QR login and scan the displayed code with WeChat. WeChatAgent creates the default local account slot and stores its account ID after login starts.
5. Choose the chats to allow and connect a DSH plugin as before.

For an existing remote daemon, turn off **由桌面应用管理本机 daemon**, enter its HTTPS URL and account ID, then save an API token with `read`, `send`, and `login` scopes for that account. Chat allowlists remain local to WeChatAgent.

The transport records event cursors, stable thread IDs, and account-bound image, voice and file references in the local data directory. It routes incoming text, image, voice and file events to the existing SocialEngine. Image input uses a bounded thumbnail through DSH; voice transcription uses the installed speech-recognition plugin and the local SILK/WAV codec; voice replies use an enabled voice synthesis plugin and the native media API. In authorized assistant chats, file receive and send tools use the native media API, verify downloaded bytes, and poll send receipts. Text and voice replies use idempotent delivery IDs. Uncertain sends remain unconfirmed and are not submitted a second time.

## OpenClaw agent provider

The model connection settings can select `OpenClaw Gateway agent`. Configure the Gateway's OpenAI-compatible Chat Completions endpoint, agent ID, and Gateway token. OpenClaw receives one text request per WeChat conversation through the Gateway agent target and its own per-agent session policy. Existing DSH remains the default provider and retains image, voice, and remote task features.

## Build and verify

The package CLI drives the native build on each host:

    npm ci
    npm run desktop:build:portable

Run the isolated local runtime smoke against the built app's project and `agent-wechat-cli` resource directories:

    node scripts/test-portable-runtime.mjs PROJECT_RESOURCES AGENT_WECHAT_CLI_RESOURCES

The smoke starts the packaged native daemon, checks its authenticated status and account API, and stops it without signing into a live account. The `.github/workflows/multiplatform.yml` matrix performs the build and smoke on macOS ARM64, Linux x64, and Windows x64.

The workflow also launches the packaged Electron app with a separate test data directory, starts its Agent WeChat daemon through the desktop control path, checks the native daemon status, and confirms the daemon is stopped when requested. This exercises each platform's bundled Node runtime and the app-to-service wiring without creating or signing in to an account.

The Windows Hook, NT reader, and foreground-input senders still require the Windows installation/build path; they are not prerequisites for the cross-platform Agent WeChat transport.
