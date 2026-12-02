#!/bin/bash
# GPU job for the simultaneous translation API (simul-mt/server.ts).
#
# Serves TalTechNLP/Hunyuan-MT-7B-simul-et-en-ru-uk with llama-server on one
# L40. The pm2 app `simul-mt` on tekst-front submits this job when a request
# arrives and scancels it after SIMUL_MT_IDLE_S (default 10 min) without
# translation traffic, so the GPU is only held while the API is in use.
#
# The server finds llama-server at the job node's NodeAddr on
# SIMUL_MT_LLAMA_PORT. It binds 0.0.0.0 on the cluster network and requires
# the bearer key in $ROOT/api-key.
#
#SBATCH --job-name=simul-mt
#SBATCH --account=tekstiks-default
#SBATCH --partition=gpu
#SBATCH --gres=gpu:1
#SBATCH --cpus-per-task=4
#SBATCH --mem=24G
#SBATCH --time=7-00:00:00
# The epilog writes slurm-<jobid>.stat into the WorkDir; keep those out of the checkout
#SBATCH --chdir=/slurm-share/aivo/simul-mt/logs
#SBATCH --output=/slurm-share/aivo/simul-mt/logs/simul-mt_%j.out
#SBATCH --error=/slurm-share/aivo/simul-mt/logs/simul-mt_%j.out

set -euo pipefail

ROOT=${SIMUL_MT_ROOT:-/slurm-share/aivo/simul-mt}
MODEL=${SIMUL_MT_MODEL:-/slurm-share/aivo/models/simul-mt/Hunyuan-MT-7B-simul-et-en-ru-uk-Q4_K.gguf}
PORT=${SIMUL_MT_LLAMA_PORT:-8095}
# Pinned copy of /slurm-share/aivo/llama.cpp/build_cuda/bin (1e9d771, CUDA 12.2, sm_89).
# LD_LIBRARY_PATH wins over the binary's RUNPATH, so the copied libggml*/libllama are used.
LLAMA_BIN=${SIMUL_MT_LLAMA_BIN:-$ROOT/llama.cpp-1e9d771}
CUDA_LIB=/slurm-share/aivo/miniconda3/envs/cuda-build/lib
export LD_LIBRARY_PATH="$LLAMA_BIN:$CUDA_LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

echo "=== simul-mt job ${SLURM_JOB_ID} on $(hostname):$PORT at $(date -Is) ==="
nvidia-smi -L

# 32 slots x 2048 tokens. A request is the system prompt plus at most 10
# chunk/translation turns, well under 1k tokens.
exec "$LLAMA_BIN/llama-server" \
  --model "$MODEL" \
  --host 0.0.0.0 --port "$PORT" \
  --api-key-file "$ROOT/api-key" \
  --n-gpu-layers 999 \
  --ctx-size 65536 --parallel 32 \
  --threads "${SLURM_CPUS_PER_TASK:-4}" \
  --no-webui --metrics
