# Offline speech and agent routing

## Routing decision

Use the existing Node bridge and Asterisk PCMU stream for every mode. Only an
active agent needs a remote speech model. The OpenAI agent uses its selected
Realtime model directly for audio, replies and tools. Caller text comes from
local Cohere when configured. The existing xAI agent remains a separate choice.
There is no OpenRouter or Pi text service. See [routing rules](#implementation-contract)
and [verification](#verification).

## Implementation contract

| Live operation | Speech path | Missing dependency or failure |
|---|---|---|
| Listen, including wait for human | Loopback Cohere only, optional Kokoro for exact speech | Reject missing ASR before dial. Stop on ASR failure. Never start an agent. |
| Playback | Local recording or Kokoro, then hang up or cold transfer | Require Kokoro for text or enabled disclosure. No ASR or model. |
| Inbound voicemail | Kokoro greeting, local beep, then Cohere | Check ASR before the greeting. Stop on playback or recognition failure. |
| Outbound screening | Cohere plus bridge answer and menu rules, Kokoro for scripted voicemail | Reject missing ASR. A likely human can start the authorised agent or handoff. No model classification. Recognition loss during screening or ringing ends the attempt. |
| OpenAI conversation | One Realtime model, optional parallel Cohere caller transcript | Reject missing agent key. Without COHERE_PORT, caller text is unavailable. Never request cloud transcription. |
| Monitored transfer | Close the agent after the private brief. Transcribe the joined call with Cohere. | Missing or failed ASR stops monitoring. The two people stay connected. |
| Mock | Existing isolated fake providers | Never use live credentials. |

Do not resolve agent credentials for listen or playback. Do not pass instructions,
tools or text keys into local ASR. Do not enable cloud transcription on later
session updates. Do not reuse recogniser state between calls. Do not interpret a
late transcript as a fresh greeting during transfer. Do not fall back to another
provider on failure.

Exact speech uses [Kokoro](../bridge/src/scripted.ts). The bridge sends 8 kHz
mono signed 16-bit little-endian PCM to [Cohere](../scripts/cohere-asr.py) over
loopback. The companion loads local files only and supports English. Keep
both ports private. Local processing does not disable authorised MCP transcript
access, call history, configured webhooks or the carrier. An active agent
receives live audio and its configured call context.

## Verification

Use [the development checks](../CONTRIBUTING.md#development) with synthetic
audio and disposable endpoints. Verify silence rejection, PCMU decoding, turn
identifiers, bounded buffering, invalid responses and cancellation. Exercise
listen without a provider key, playback without ASR, local screening and
OpenAI session updates without an input transcription model. Check the
[preflight tool](mcp.md#call-preflight) before a real operation.

## Local companions

Use Python 3.11 on a staging host. The recogniser uses CUDA with BF16 if available and otherwise runs on CPU with float32. CPU transcription may exceed the ten-second per-utterance timeout. Keep the bridge and both companions in the same loopback namespace. Linux host networking supports this. Docker Desktop and a GPU on a separate LAN machine are not supported by these defaults. Never expose companion ports to the LAN.

Supply your own authorized local model files. Review the [Cohere Transcribe 2 Nano model card](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano) and [Kokoro ONNX instructions](https://github.com/thewh1teagle/kokoro-onnx). Use a complete local snapshot of `CohereLabs/cohere-transcribe-2.0-nano` or the larger `CohereLabs/cohere-transcribe-2.0`. The ASR script uses native Transformers support and loads local files only. Install PyTorch for your hardware.

```sh
python3.11 -m venv .venv-asr
.venv-asr/bin/python -m pip install 'transformers[torch,audio]==5.27.0' scipy numpy
python3.11 -m venv .venv-tts
.venv-tts/bin/python -m pip install kokoro-onnx scipy numpy
```

Start each companion in its own terminal from the repo root. Substitute your local paths.

```sh
.venv-asr/bin/python scripts/cohere-asr.py /models/cohere-transcribe-2.0-nano --port 8895 --rolling
```

```sh
.venv-tts/bin/python scripts/kokoro-render.py /models/kokoro-v1.0.onnx /models/voices-v1.0.bin --voice af_sarah --language en-us --port 8894
```

Set distinct loopback ports in the bridge environment and recreate the bridge
after changes. Set `GROK_MODE=live` for real speech. A keyless environment can
run listen and playback. For the active agent set `VOICE_PROVIDER=openai` and
supply `OPENAI_API_KEY` privately. Check for saved dashboard or assistant
overrides as described in [configuration](configuration.md#openai-realtime).
A successful local health check indicates that the model loaded. It does not
measure recognition quality or transcription latency.

Speech detection requires 60 ms above the energy threshold. Each turn ends
after 500 ms of quiet or 30 seconds of continuous audio. The recogniser queues
up to two more turns behind a pending request. Overflow, invalid responses and
timeouts stop recognition. Optional OpenAI caller transcription can fail without
ending the conversation. Features that rely on caller text, including callback
confirmation, then lack evidence to proceed. For live OpenAI calls only a
nonempty result for the latest local utterance can authorise a callback. A
new speech start, missing result or recognition failure invalidates prior text.

Live listen sends a growing snapshot every two seconds of buffered turn audio
when the bridge has no recognition request pending for that call. The bridge
skips busy intervals, gives each snapshot two seconds to respond, and cancels
its request when the turn stops. The companion loads a separate CPU model
instance for previews before accepting requests. Final turns and readiness
checks can proceed while a preview is running. A busy worker skips new previews.
Updating the bridge alone with an older companion still works for final
transcripts. Update the companion script to enable previews.

The extra CPU model uses additional memory. The `--rolling` flag enables it.
Omit the flag to load one model and serve final transcripts only.
On CPU-only hosts both recognition paths share CPU capacity. At hangup the
bridge ends the current turn immediately and waits up to five seconds for
pending final transcripts.
[Transcript polling](mcp.md#transcript-waits) exposes the latest provisional
text separately from the final transcript. Use only completed transcripts
for supervised handoff decisions and call records.

```ini
COHERE_PORT=8895
KOKORO_PORT=8894
```
