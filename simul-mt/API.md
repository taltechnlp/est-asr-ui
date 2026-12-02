# Simultaneous translation API

Live translation of text that arrives a few words at a time, such as streaming speech
recognition output. The model is
[TalTechNLP/Hunyuan-MT-7B-simul-et-en-ru-uk](https://huggingface.co/TalTechNLP/Hunyuan-MT-7B-simul-et-en-ru-uk-GGUF),
a Hunyuan-MT-7B finetuned at TalTech for chunk-by-chunk simultaneous translation
([EACL 2026 demo paper](https://aclanthology.org/2026.eacl-demo.40.pdf)).

Base URL: `https://tekstiks.ee/translate/v1/`

Language pairs: `et-en`, `en-et`, `et-ru`, `ru-et`, `et-uk`, `uk-et` (`ua` is accepted for
Ukrainian).

## Authentication

Every endpoint except this page needs an API key. Send it as a header:

```
Authorization: Bearer <key>
```

Browsers cannot set headers on a WebSocket, so the stream also accepts the key as a query
parameter: `wss://tekstiks.ee/translate/v1/stream?api_key=<key>`. A key in browser code is
visible to every user of the page; if that matters, open the stream from your own backend
instead. A missing or wrong key gets `401` with `{"error":"unauthorized"}`.

## How it works

Source text is cut into 5-word chunks. Each chunk is translated in the context of the last
10 chunks and their translations, so a translation can wait for more context (an empty
result) and catch up in a later chunk. A chunk takes about 0.1 s to translate (Russian and
Ukrainian about 0.25 s).

The model runs on a GPU that is released after 10 minutes without translation requests. The
first request after that waits for the model to start, usually 5 to 15 seconds, longer if
all GPUs are busy. Send `start` (stream) or `POST /warmup` when a user opens your UI so the
model is ready by the time they speak.

## WebSocket stream: `wss://tekstiks.ee/translate/v1/stream`

The server does the chunking and keeps the context. All messages are JSON text frames.

Client to server:

| Message                                          | Meaning                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `{"type":"start","source":"et","target":"en"}`   | Begin (or restart) a stream. Optional `"chunk_words"`: 3 to 10, default 5. Clears the context.                       |
| `{"type":"text","text":"Tere tulemast kuulama"}` | Append source words. Send whole words, e.g. finalized speech recognition words. A space is implied between messages. |
| `{"type":"flush"}`                               | Translate the words left over (fewer than a chunk), e.g. when the speaker pauses or stops.                           |

Server to client:

| Message                                                                                                     | Meaning                                                                                         |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `{"type":"started","source":"et","target":"en","chunk_words":5,"gpu":"off"}`                                | Reply to `start`.                                                                               |
| `{"type":"status","gpu":"ready"}`                                                                           | The model state changed: `off`, `queued` (waiting for a free GPU), `starting`, `ready`.         |
| `{"type":"translation","seq":0,"source":"Tere tulemast kuulama mu ettekannet.","text":"Welcome to listen"}` | Translation of one chunk, in order. `text` can be empty while the model waits for more context. |
| `{"type":"flushed"}`                                                                                        | Everything sent before the `flush` has been translated.                                         |
| `{"type":"error","code":"backlog","message":"..."}`                                                         | A problem. Errors about a chunk carry its `seq`.                                                |

Show the translation by appending each `text` with a space. Text you send while the model
is starting is queued and translated once it is ready.

Browser:

```js
const ws = new WebSocket(`wss://tekstiks.ee/translate/v1/stream?api_key=${KEY}`);
ws.onopen = () => ws.send(JSON.stringify({ type: 'start', source: 'et', target: 'en' }));
ws.onmessage = (e) => {
	const msg = JSON.parse(e.data);
	if (msg.type === 'translation' && msg.text) output.textContent += ' ' + msg.text;
	if (msg.type === 'error') console.warn(msg);
};
// Whenever your speech recognizer finalizes words:
const onFinalWords = (words) => ws.send(JSON.stringify({ type: 'text', text: words }));
// When the speaker pauses or stops:
const onPause = () => ws.send(JSON.stringify({ type: 'flush' }));
```

Node 22+ or Bun. Their built-in `WebSocket` cannot set headers either, so use the query
parameter, or the `ws` package with `{ headers: { Authorization: 'Bearer ' + KEY } }`:

```js
const ws = new WebSocket(`wss://tekstiks.ee/translate/v1/stream?api_key=${process.env.KEY}`);
ws.onopen = () => {
	ws.send(JSON.stringify({ type: 'start', source: 'et', target: 'en' }));
	ws.send(JSON.stringify({ type: 'text', text: 'Tere tulemast kuulama mu ettekannet.' }));
	ws.send(JSON.stringify({ type: 'text', text: 'Täna tahaksin ma rääkida keeletehnoloogiast.' }));
	ws.send(JSON.stringify({ type: 'flush' }));
};
ws.onmessage = (e) => {
	const msg = JSON.parse(e.data);
	if (msg.type === 'translation') console.log(msg.text);
	if (msg.type === 'flushed') ws.close();
};
```

Python (`pip install websockets`, version 14 or newer):

```python
import asyncio, json, os, websockets

async def main():
    url = "wss://tekstiks.ee/translate/v1/stream"
    headers = {"Authorization": f"Bearer {os.environ['KEY']}"}
    async with websockets.connect(url, additional_headers=headers) as ws:
        await ws.send(json.dumps({"type": "start", "source": "et", "target": "en"}))
        for words in ["Tere tulemast kuulama", "mu ettekannet. Täna tahaksin", "ma rääkida keeletehnoloogiast."]:
            await ws.send(json.dumps({"type": "text", "text": words}))
        await ws.send(json.dumps({"type": "flush"}))
        async for raw in ws:
            msg = json.loads(raw)
            if msg["type"] == "translation":
                print(msg["text"], end=" ", flush=True)
            elif msg["type"] == "flushed":
                break

asyncio.run(main())
```

Limits: 4000 characters per message, 600 words waiting per stream.

## One chunk over HTTP: `POST /chunk`

For clients that do their own chunking. Send the chunk and up to 10 previous chunks with
the translations the API returned for them.

```sh
curl -s https://tekstiks.ee/translate/v1/chunk \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "source": "et", "target": "en",
  "text": "Täna tahaksin ma",
  "history": [{"source": "Tere tulemast kuulama mu", "translation": "Welcome to listen"},
              {"source": "ettekannet.", "translation": "to my presentation."}]
}'
# {"source":"Täna tahaksin ma","translation":"Today, I"}
```

`text` can have up to 60 words. If the model is not ready within 90 seconds the answer is
`503` with `"error":"gpu_busy"` or `"gpu_starting"` and a `Retry-After` header.

## Other endpoints

- `GET /status`: model state (`gpu`), seconds until the GPU is released (`idle_release_in_s`),
  open streams, supported pairs.
- `POST /warmup`: start the model without translating anything. Answers `202` at once.

Errors are JSON: `{"error":"<code>","message":"..."}` with a 4xx or 5xx status. Too many
requests from one address (more than about 10 per second, or 20 open connections) get `429`.
Text is not stored or logged.
