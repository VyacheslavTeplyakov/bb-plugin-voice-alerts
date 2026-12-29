#!/usr/bin/env bash
set -euo pipefail

VOICE="${1:-ru_RU-ruslan-medium}"
DATA_DIR="${BB_VOICE_ALERTS_DIR:-$HOME/.local/share/bb-voice-alerts}"
VENV_DIR="$DATA_DIR/venv"
MODELS_DIR="$DATA_DIR/models"

mkdir -p "$MODELS_DIR"

echo "==> Installing piper-tts into $VENV_DIR"
if command -v uv >/dev/null 2>&1; then
  uv venv "$VENV_DIR" --clear
  uv pip install --python "$VENV_DIR/bin/python" piper-tts
elif command -v python3 >/dev/null 2>&1; then
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip piper-tts
else
  echo "Error: neither 'uv' nor 'python3' found in PATH." >&2
  exit 1
fi

echo "==> Downloading Piper voice model: $VOICE"
"$VENV_DIR/bin/python" -m piper.download_voices --data-dir "$MODELS_DIR" "$VOICE"

echo ""
echo "Done!"
echo "  Piper binary: $VENV_DIR/bin/piper"
echo "  Voice model:  $MODELS_DIR/$VOICE.onnx"
echo ""
echo "If you chose a non-default voice, configure BB with:"
echo "  bb plugin config voice-alerts set modelPath \"$MODELS_DIR/$VOICE.onnx\""
