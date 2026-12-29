# Local speech with a remote text model

This experimental mode keeps the Asterisk media path, transcription and speech synthesis on one trusted Linux host. It reuses the authenticated MCP server, call approval, dialling rules and Asterisk playback controls. It does not change SIM or landline routing. Leave the existing installation untouched while testing.

| Shared voice setting | Text destination | Actions |
|---|---|---|
| `VOICE_PROVIDER=local` | [Gemini 3.1 Flash Lite](https://openrouter.ai/google/gemini-3.1-flash-lite) through OpenRouter, using only `OPENROUTER_API_KEY` | One validated bridge tool per completed turn |
| `VOICE_PROVIDER=local-pi` | Pi 1.12.0 through ChatGPT sign-in, `openai-codex` and `gpt-6-astra` | Speech only. The independent MCP operator can still control the call. |

## Check the branch without credentials

From the repository root use Node 24, npm and a non-root account. The first block uses loopback fakes, an intercepted text stream and stub child processes. It needs no model files, login, GPU or phone. The full offline bridge suite also runs these checks via `npm test`.

```sh
(cd bridge && npm ci && npm run typecheck && node test/cascade-check.ts && node test/pi-check.js)
```

For the [isolated Docker suite](../CONTRIBUTING.md#development), use a Linux Docker user with Compose v2, jq, Perl and OpenSSL. It builds from the checkout, generates disposable passwords, publishes no ports and runs in a network namespace with loopback only. It exercises the original mock, simulated OpenAI SIP transfers and a separate local speech process with fake ARI. It does not exercise a GPU or the subscription service.

```sh
docker build --pull --tag voice-call-mcp:ci ./bridge
./scripts/ci-mock-calls.sh voice-call-mcp:ci
```

## What leaves the machine

Asterisk supplies 8 kHz PCMU. The bridge decodes each utterance to mono signed 16-bit PCM, sends it to loopback Cohere ASR, and sends reply text to loopback Kokoro. Kokoro produces 8 kHz PCM that the bridge encodes back to PCMU. Local disclosure, operator `say` and voicemail playback use the same renderer. The assistant waits for Asterisk to confirm protected disclosure playback. A renderer failure stops the call. No audio, recording or codec input is attached to a text request.

**Caller transcripts leave the host.** The selected text provider receives the assistant name, direction, objective, call instructions, recent operator updates and up to ten recent dialogue entries. These can contain sensitive facts, caller speech, keypad input and private briefing notes. OpenRouter also receives available tool schemas and recent tool results. The endpoint is fixed to `https://openrouter.ai/api/v1/chat/completions` and redirects are rejected. Pi controls its own ChatGPT connection and can include client and working-directory metadata. Review applicable privacy, consent and subscription terms before use. Existing MCP, webhook, local transcript storage and carrier settings still apply.

The bridge omits automatic caller ID, phone book data, the standing profile and private context packs from this prompt. Supply necessary instructions separately. Outbound contact, conversation context and context pack inputs are rejected. Local voicemail listening and human-answer screening use transcription only. Automatic menu navigation still uses the bridge's existing rules. No cloud speech fallback is configured.

## Optional host setup for later use

The following steps install software and can incur provider usage after activation. They are separate from the synthetic checks. Use a staging host with a CUDA-capable RTX 4080-class GPU, compatible NVIDIA driver and Python 3.11. Keep the bridge and both companions in the same loopback namespace. Linux host networking supports this. Docker Desktop and a GPU on a separate LAN machine are not supported by these defaults. Never expose companion ports to the LAN.

Supply your own authorized local model files. Review the [Cohere Transcribe 2 Nano model card](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) and [Kokoro ONNX instructions](https://github.com/thewh1teagle/kokoro-onnx). Use a complete local snapshot of `CohereLabs/cohere-transcribe-2.0-nano` or the larger `CohereLabs/cohere-transcribe-2.0`. The ASR script requires CUDA, BF16 and native Transformers support. It loads local files only. The commands assume CUDA-compatible PyTorch wheels are available for the host. Verify CUDA support before starting the service.

```sh
python3.11 -m venv .venv-asr
.venv-asr/bin/python -m pip install 'transformers[torch,audio]==5.27.0' scipy numpy
.venv-asr/bin/python -c 'import torch; assert torch.cuda.is_available() and torch.cuda.is_bf16_supported()'
python3.11 -m venv .venv-tts
.venv-tts/bin/python -m pip install kokoro-onnx scipy numpy
```

Start each companion in its own terminal from the repo root. Substitute your local paths.

```sh
.venv-asr/bin/python scripts/cohere-asr.py /models/cohere-transcribe-2.0-nano --port 8895
```

```sh
.venv-tts/bin/python scripts/kokoro-render.py /models/kokoro-v1.0.onnx /models/voices-v1.0.bin --voice af_sarah --language en-us --port 8894
```

Use the shared voice service with no account preset on the selected assistant. Existing xAI and OpenAI presets remain available when switching back. To prevent an accidental cloud audio path, selecting a preset in local mode rejects the call. Keep the host-only port settings in the bridge environment. Set the shared service in the dashboard if dashboard-managed preferences override the environment. Recreate the staging bridge after environment changes.

```ini
COHERE_PORT=8895
KOKORO_PORT=8894
GROK_MODE=live
VOICE_PROVIDER=local
ENABLE_REAL_WORLD_DIALLING=false
```

For `local`, enter the dedicated OpenRouter key in Voice service or supply `OPENROUTER_API_KEY` privately to the bridge. For Pi, set `VOICE_PROVIDER=local-pi` and follow the next section. Neither path requires an xAI or OpenAI Platform key. Both use live text services and can consume credits or quota. Mock mode remains available with xAI. To return to mock choose `VOICE_PROVIDER=xai` and `GROK_MODE=mock` together.

## Optional subscription companion

Use a separate unprivileged Linux account named `voice-pi` with home `/var/lib/voice-pi` and a private directory `/var/lib/voice-pi/agent` (mode 0700). Give its group access only to the socket directory `/run/voice-pi`. Use a dedicated shared group for that directory, owned by the service account with mode 2750, and add the bridge process to that group. The setgid directory ensures that the socket inherits the group. Recreate the runtime directory on reboot. Keep the profile outside the checkout and never mount it into the bridge.

Install the pinned [Pi package](https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/1.12.0) with Node 24 in a separate administrator-owned prefix. The service account must not be able to replace the executable. Node must be on `/usr/local/bin` or `/usr/bin`.

```sh
npm install --prefix /opt/voice-pi --save-exact @earendil-works/pi-coding-agent@1.12.0
```

As the service account, manually sign in once using the [documented Codex subscription login](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/subscriptions.md). Start in an empty directory. Choose account sign-in only. Do not add API keys, model overrides, settings or packages. Never copy a login from another profile.

```sh
export PI_CODING_AGENT_DIR=/var/lib/voice-pi/agent
/opt/voice-pi/node_modules/.bin/pi auth login openai-codex
/opt/voice-pi/node_modules/.bin/pi auth check --provider openai-codex --json --no-refresh
node /path/to/voice-call-mcp/scripts/pi-turn.mjs
```

For Compose, add this to a private override with the numeric socket group ID. Mount only the socket directory. Native Linux bridge processes can use the same path directly.

```yaml
services:
  bridge:
    group_add:
      - "${VOICE_PI_GID:?Set the shared socket group ID}"
    volumes:
      - /run/voice-pi:/run/voice-pi:ro
```

Each turn requires a ready OAuth status, then launches one [print-mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/cli.md) process with fixed arguments, a fresh directory, a minimal environment and JSON on stdin. Tool access, extensions, MCP, skills, prompt templates, project context and session storage are disabled. Startup checks run offline. Only a completed text response from the selected model can be spoken. No generated command or JSON is executed. Unsupported model access, expired login, quota exhaustion, CLI errors or timeout end the turn and call. There is no fallback to OpenRouter. Expect two CLI startups per spoken turn, subscription limits and variable latency. The companion handles one request at a time, with an 18-second overall deadline and a 512 KiB CLI output cap.

## Current limits

- English only, single configured Kokoro voice. Use one call at a time. No callback tasks, including outbound voicemail that requires a callback. Pi cannot choose saved greetings, request tools or autonomously transfer via an LLM action.
- Energy-based endpointing uses 60 ms of speech and 500 ms of quiet. Noise, echoes and short interjections can cause missed or premature turns. At most 30 seconds per utterance and two waiting utterances. Overflow and companion errors stop the call. Speech overlapping another reply cancels the pending generation.
- OpenRouter streams are assembled and validated before playback or action. Mixed speech plus tool calls, parallel calls, incomplete streams and duplicate actions fail closed. This adds latency. Local models, real-world acoustics, subscription availability and end-to-end response time require separate validation.
