"""Count raw text with the offline DeepSeek V4 Flash/Pro tokenizer (no chat template)."""

from pathlib import Path

from tokenizers import Tokenizer


# https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/blob/60d8d70770c6776ff598c94bb586a859a38244f1/tokenizer.json
_TOKENIZER = Tokenizer.from_file(str(Path(__file__).with_name("tokenizer") / "tokenizer.json")).compile()


def count(text: str) -> int:
    return len(_TOKENIZER.encode(text, add_special_tokens=False))
