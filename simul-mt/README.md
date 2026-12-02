# simul-mt: simultaneous translation API

Key-protected public API at `https://tekstiks.ee/translate/v1/` for
[TalTechNLP/Hunyuan-MT-7B-simul-et-en-ru-uk](https://huggingface.co/TalTechNLP/Hunyuan-MT-7B-simul-et-en-ru-uk-GGUF)
(Q4_K GGUF). The API itself is documented in [API.md](API.md), which the service also
serves at `GET /translate/v1/`.

## Pieces

- `server.ts`: pm2 app `simul-mt` (bun, `127.0.0.1:5190`, defined in `../ecosystem.config.cjs`).
  It chunks streams, builds the prompts and owns the GPU job.
- `simul_mt.sbatch`: Slurm job `simul-mt`, which runs llama-server on one L40 (`--gres=gpu:1`)
  on port 8095 of the node, behind the bearer key in `/slurm-share/aivo/simul-mt/api-key`.
- nginx: `location /translate/` in `/etc/nginx/sites-enabled/tekstiks.ee.conf` proxies to
  :5190. Rate limits and the WebSocket `Connection` map are in `/etc/nginx/conf.d/simul-mt.conf`.
- `/slurm-share/aivo/simul-mt/`: the api key, job logs, and `llama.cpp-1e9d771/`, a pinned copy
  of `/slurm-share/aivo/llama.cpp/build_cuda/bin` (CUDA 12.2 from the `cuda-build` conda env).
- Model: `/slurm-share/aivo/models/simul-mt/Hunyuan-MT-7B-simul-et-en-ru-uk-Q4_K.gguf`.

## API keys

Clients authenticate with keys listed in `~aiolev/simul-mt-keys` on tekst-front (mode 600,
`SIMUL_MT_KEYS_FILE` to move it), one `<key> <client name>` per line, `#` for comments. The
server re-reads the file within 5 s of a change, so adding or revoking a client needs no
restart. A missing or empty file rejects everyone. Stream logs name the client. New key:
`echo "smt-$(openssl rand -hex 24) <client name>" >> ~/simul-mt-keys`.

nginx logs `/translate/` requests without query strings (`log_format simul_mt`), because
browser WebSockets pass the key as `?api_key=`.

## GPU lifecycle

There is no GPU job while the API is unused. The first request that needs the model runs
`sbatch`, and requests wait while the job is queued and llama-server loads. That takes about
4 s when the node has the model in its page cache, longer on a cold node or while both GPUs
are busy. After `SIMUL_MT_IDLE_S` (600 s) without translation requests and with none in flight,
the server scancels the job. Open but quiet WebSocket streams do not keep the GPU.

The job competes with the on-demand ASR Ray workers for the two L40s. While it holds one,
an ASR overflow worker waits for the other, and vice versa.

When pm2 restarts the server it adopts a running `simul-mt` job instead of submitting a new
one. A job that ends on its own (walltime, node failure, scancel) is resubmitted by the next
request. A running job whose llama-server is not healthy within 300 s is cancelled.

## Model details

The prompt follows LLaMA-Factory's `hunyuan` template, which the finetune used: one
`<|startoftext|>`, the system prompt `You are a professional {Src}-to-{Tgt} simultaneous
interpreter. Translate the following conversations into {Tgt}` + `<|extra_4|>`, then
`chunk<|extra_0|>translation<|eos|>` per turn. The GGUF's own jinja template and llama.cpp's
built-in Hunyuan template add more `<|startoftext|>` tokens; the outputs are nearly the same.
Chunks are 5 words and the context is the last 10 turns, as in the EACL 2026 demo. User text
is stripped of `<|`/`|>` because llama-server parses special tokens in raw prompts.

Measured 2026-12-02 on an L40: about 90 ms per et->en chunk, 120 ms en->et, 200-250 ms
et->ru/uk. With 40 streams sending chunks at the same moment, p90 was 0.7 s (et->en) and
1.4 s (et->uk).

## Operating

```sh
pm2 logs simul-mt                         # job submit/ready/release, stream summaries (no text)
curl -s localhost:5190/v1/status          # gpu state, idle countdown
squeue --me -n simul-mt                   # the GPU job
ls /slurm-share/aivo/simul-mt/logs/       # llama-server output per job
```

Testing a change: run a second copy beside prod with its own port and job name, e.g.
`SIMUL_MT_PORT=5191 SIMUL_MT_IDLE_S=60 SIMUL_MT_JOB_NAME=simul-mt-dev bun simul-mt/server.ts`.
Each job takes a whole GPU, so a dev job lands on the other node and both can use port 8095.

Switching to the FP16 GGUF (15 GB, slower to load and decode; not measured here): download it
next to the Q4_K file and set `SIMUL_MT_MODEL` in the pm2 env (sbatch inherits it).
