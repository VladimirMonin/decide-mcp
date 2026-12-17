#!/usr/bin/env python3
"""Step 0 [PAID] multimodal probe for OpenRouter Decisions API (gemini-decision-2).

Checks the minimal text/image/audio/video/PDF matrix and whether extra
per-part parameters (resolution, fps, start_offset/end_offset, page_options)
are forwarded, ignored, or rejected by OpenRouter.

Reads OPENROUTER_API_KEY from the environment or the repository .env. Never
prints/stores API keys, Authorization headers, raw base64, or personal paths.
Sanitized raw responses and summary go to artifacts/ (ignored by git).
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from probe_multimodal_full import (
    Q_AUDIO,
    Q_IMAGE,
    Q_PDF,
    Q_VIDEO,
    configure_stdio,
    load_dotenv_values,
    make_probe_pdf,
    observe_answers,
    sanitize_text,
    write_json,
)

MODEL = "google/gemini-decision-2"
DEFAULT_BASE_URL = "https://openrouter.ai/api/v1"
USD_PER_TOKEN_PROMPT = 0.10 / 1_000_000

ALL_PROBES = (
    "openrouter",
)


def safe_endpoint(url: str) -> str:
    parsed = urlsplit(url)
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"


def b64_file(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def call_openrouter(
    api_key: str,
    base_url: str,
    probe_name: str,
    path_suffix: str,
    state: Any,
    questions: dict[str, Any],
    request_summary: dict[str, Any],
    out_dir: Path,
) -> dict[str, Any]:
    url = f"{base_url.rstrip('/')}/{path_suffix.lstrip('/')}"
    body = {
        "model": MODEL,
        "state": state,
        "questions": questions,
    }
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    print(
        f"[PAID] probe={probe_name} provider=openrouter model={MODEL} path=/{path_suffix.lstrip('/')}",
        flush=True,
    )
    started = time.perf_counter()
    status: int | None = None
    raw_text = ""
    error_type: str | None = None
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            status = response.status
            raw_text = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        status = exc.code
        error_type = type(exc).__name__
        raw_text = exc.read().decode("utf-8", errors="replace")
    except Exception as exc:
        error_type = type(exc).__name__
        raw_text = json.dumps(
            {"error": {"message": sanitize_text(str(exc), api_key)[:1000]}},
            ensure_ascii=False,
        )
    latency_ms = round((time.perf_counter() - started) * 1000, 1)
    raw_text = sanitize_text(raw_text, api_key)
    try:
        parsed: Any = json.loads(raw_text)
    except Exception:
        parsed = {"raw_text": raw_text[:4000]}
    write_json(out_dir / "raw" / f"{probe_name}.json", parsed)

    usage = parsed.get("usage") if isinstance(parsed, dict) else None
    result: dict[str, Any] = {
        "probe": probe_name,
        "provider": "openrouter",
        "model_requested": MODEL,
        "path": f"/{path_suffix.lstrip('/')}",
        "status": status,
        "ok": status is not None and 200 <= status < 300,
        "latency_ms": latency_ms,
        "endpoint": safe_endpoint(url),
        "request": request_summary,
        "response_fields": sorted(parsed.keys()) if isinstance(parsed, dict) else [],
        "usage": usage,
        "response_model": (
            parsed.get("model") if isinstance(parsed, dict) else None
        ),
        "upstream_provider": (
            parsed.get("provider") if isinstance(parsed, dict) else None
        ),
        "answers": parsed.get("answers") if isinstance(parsed, dict) else None,
        "observations": observe_answers(parsed),
    }
    if error_type is not None:
        result["error_type"] = error_type
    if not result["ok"]:
        result["error"] = (
            parsed if parsed is not None else {"raw_text": raw_text[:2000]}
        )
    write_json(out_dir / "probes" / f"{probe_name}.json", result)

    if result["ok"]:
        input_tokens = usage.get("input_tokens") if isinstance(usage, dict) else None
        cost = usage.get("cost") if isinstance(usage, dict) else None
        print(
            f"{probe_name}: HTTP {status} · {latency_ms} ms · "
            f"input_tokens={input_tokens} cost_usd={cost} model={result.get('response_model')}",
            flush=True,
        )
    else:
        error_code = None
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                error_code = err.get("code") or err.get("type")
        print(
            f"{probe_name}: HTTP {status} FAIL · {latency_ms} ms · error_code={error_code}",
            flush=True,
        )
    return result


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", default="artifacts/gemini-d2-or-probe")
    parser.add_argument("--media-dir", default="artifacts/gemini-d2-probe")
    parser.add_argument("--video", default=None)
    parser.add_argument("--frame", default=None)
    parser.add_argument("--audio", default=None)
    args = parser.parse_args(argv)

    root = Path(__file__).resolve().parent.parent
    out_dir = (root / args.out_dir).resolve()
    media_dir = (root / args.media_dir).resolve()
    video_path = (
        Path(args.video).resolve() if args.video else media_dir / "source.mp4"
    )
    frame_path = (
        Path(args.frame).resolve() if args.frame else media_dir / "frame_mid.png"
    )
    audio_path = (
        Path(args.audio).resolve() if args.audio else media_dir / "audio.wav"
    )

    env_values = load_dotenv_values(root / ".env")
    api_key = (
        os.environ.get("OPENROUTER_API_KEY")
        or env_values.get("OPENROUTER_API_KEY")
        or ""
    ).strip()
    base_url = (
        os.environ.get("OPENROUTER_BASE_URL")
        or env_values.get("OPENROUTER_BASE_URL")
        or DEFAULT_BASE_URL
    ).strip().rstrip("/")

    out_dir.mkdir(parents=True, exist_ok=True)
    summary_path = out_dir / "summary.json"
    summary: dict[str, Any] = {}
    if summary_path.exists():
        try:
            summary = json.loads(summary_path.read_text(encoding="utf-8"))
        except Exception:
            summary = {}
    summary.update(
        {
            "provider": "openrouter",
            "model": MODEL,
            "base_url": base_url,
            "updated_at": datetime.now(timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
            "pricing": {
                "prompt_usd_per_token": USD_PER_TOKEN_PROMPT,
                "completion_usd_per_token": 0,
            },
        }
    )
    summary.setdefault("probes", {})

    if not api_key:
        summary["status"] = "NOT_RUN"
        summary["reason"] = "OPENROUTER_API_KEY is not set in environment or .env"
        write_json(summary_path, summary)
        print(
            "OpenRouter: NOT RUN (OPENROUTER_API_KEY is not set in environment or .env)",
            flush=True,
        )
        return 0

    summary["status"] = "RAN"
    summary.pop("reason", None)

    for label, path in (("frame", frame_path), ("audio", audio_path), ("video", video_path)):
        if not path.is_file():
            print(f"missing {label} artifact: {path.name}", file=sys.stderr)
            return 2

    def save_summary() -> None:
        total_in = 0
        total_out = 0
        total_cost = 0.0
        for probe in summary.get("probes", {}).values():
            if not isinstance(probe, dict):
                continue
            usage = probe.get("usage")
            if not isinstance(usage, dict):
                continue
            value_in = usage.get("input_tokens")
            value_out = usage.get("output_tokens")
            cost = usage.get("cost")
            if isinstance(value_in, int):
                total_in += value_in
            if isinstance(value_out, int):
                total_out += value_out
            if isinstance(cost, (int, float)):
                total_cost += float(cost)
        summary["totals"] = {
            "input_tokens": total_in,
            "output_tokens": total_out,
            "cost_usd": round(total_cost, 8),
            "estimated_cost_usd_from_tokens": round(
                total_in * USD_PER_TOKEN_PROMPT, 8
            ),
            "paid_http_calls": sum(
                1
                for probe in summary.get("probes", {}).values()
                if isinstance(probe, dict)
            ),
        }
        write_json(summary_path, summary)

    def record(probe_name: str, result: dict[str, Any]) -> None:
        summary["probes"][probe_name] = result
        save_summary()

    # --- text on both documented paths -------------------------------------
    text_state = "The cat is sleeping on the sofa."
    text_questions = {
        "has_cat": {
            "type": "noul",
            "instructions": "Does the text say that a cat is on the sofa?",
        }
    }
    text_summary = {
        "state_kind": "plain_text_string",
        "state_chars": len(text_state),
        "question_ids": sorted(text_questions.keys()),
    }
    record(
        "text_systemone",
        call_openrouter(
            api_key,
            base_url,
            "text_systemone",
            "systemone",
            text_state,
            text_questions,
            text_summary,
            out_dir,
        ),
    )
    record(
        "text_decisions",
        call_openrouter(
            api_key,
            base_url,
            "text_decisions",
            "decisions",
            text_state,
            text_questions,
            text_summary,
            out_dir,
        ),
    )

    # --- image --------------------------------------------------------------
    image_b64 = b64_file(frame_path)
    image_uri = f"data:image/png;base64,{image_b64}"
    image_bytes = frame_path.stat().st_size
    image_text = "Answer the questions about the attached image."

    image_basic_state = [
        image_text,
        {
            "type": "image_url",
            "image_url": {"url": image_uri, "detail": "low"},
        },
    ]
    record(
        "image_basic",
        call_openrouter(
            api_key,
            base_url,
            "image_basic",
            "systemone",
            image_basic_state,
            Q_IMAGE,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached image"},
                    {
                        "type": "image_url",
                        "image_url": {"detail": "low", "url_encoding": "data_uri_base64"},
                        "data_bytes": image_bytes,
                    },
                ],
                "question_ids": sorted(Q_IMAGE.keys()),
            },
            out_dir,
        ),
    )
    record(
        "image_resolution_top",
        call_openrouter(
            api_key,
            base_url,
            "image_resolution_top",
            "systemone",
            [
                image_text,
                {
                    "type": "image_url",
                    "image_url": {"url": image_uri, "detail": "low"},
                    "resolution": "ultra_high",
                },
            ],
            Q_IMAGE,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached image"},
                    {
                        "type": "image_url",
                        "image_url": {"detail": "low", "url_encoding": "data_uri_base64"},
                        "resolution": "ultra_high",
                        "data_bytes": image_bytes,
                    },
                ],
                "question_ids": sorted(Q_IMAGE.keys()),
            },
            out_dir,
        ),
    )
    record(
        "image_resolution_nested",
        call_openrouter(
            api_key,
            base_url,
            "image_resolution_nested",
            "systemone",
            [
                image_text,
                {
                    "type": "image_url",
                    "image_url": {
                        "url": image_uri,
                        "detail": "low",
                        "resolution": "ultra_high",
                    },
                },
            ],
            Q_IMAGE,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached image"},
                    {
                        "type": "image_url",
                        "image_url": {
                            "detail": "low",
                            "resolution": "ultra_high",
                            "url_encoding": "data_uri_base64",
                        },
                        "data_bytes": image_bytes,
                    },
                ],
                "question_ids": sorted(Q_IMAGE.keys()),
            },
            out_dir,
        ),
    )

    # --- audio --------------------------------------------------------------
    audio_b64 = b64_file(audio_path)
    audio_bytes = audio_path.stat().st_size
    record(
        "audio_wav",
        call_openrouter(
            api_key,
            base_url,
            "audio_wav",
            "systemone",
            [
                "Answer the question about the attached audio.",
                {
                    "type": "input_audio",
                    "input_audio": {"data": audio_b64, "format": "wav"},
                },
            ],
            Q_AUDIO,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached audio"},
                    {
                        "type": "input_audio",
                        "input_audio": {
                            "format": "wav",
                            "data_encoding": "raw_base64",
                        },
                        "data_bytes": audio_bytes,
                    },
                ],
                "question_ids": sorted(Q_AUDIO.keys()),
            },
            out_dir,
        ),
    )

    # --- video --------------------------------------------------------------
    video_b64 = b64_file(video_path)
    video_bytes = video_path.stat().st_size
    video_uri = f"data:video/mp4;base64,{video_b64}"
    video_text = "Answer the questions about the attached video."
    video_basic_state = [
        video_text,
        {
            "type": "video_url",
            "video_url": {"url": video_uri},
        },
    ]
    record(
        "video_basic",
        call_openrouter(
            api_key,
            base_url,
            "video_basic",
            "systemone",
            video_basic_state,
            Q_VIDEO,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached video"},
                    {
                        "type": "video_url",
                        "video_url": {"url_encoding": "data_uri_base64"},
                        "data_bytes": video_bytes,
                    },
                ],
                "question_ids": sorted(Q_VIDEO.keys()),
            },
            out_dir,
        ),
    )
    record(
        "video_params_top",
        call_openrouter(
            api_key,
            base_url,
            "video_params_top",
            "systemone",
            [
                video_text,
                {
                    "type": "video_url",
                    "video_url": {"url": video_uri},
                    "resolution": "low",
                    "fps": 2,
                    "start_offset": "0s",
                    "end_offset": "5s",
                },
            ],
            Q_VIDEO,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached video"},
                    {
                        "type": "video_url",
                        "video_url": {"url_encoding": "data_uri_base64"},
                        "resolution": "low",
                        "fps": 2,
                        "start_offset": "0s",
                        "end_offset": "5s",
                        "data_bytes": video_bytes,
                    },
                ],
                "question_ids": sorted(Q_VIDEO.keys()),
            },
            out_dir,
        ),
    )
    record(
        "video_params_nested",
        call_openrouter(
            api_key,
            base_url,
            "video_params_nested",
            "systemone",
            [
                video_text,
                {
                    "type": "video_url",
                    "video_url": {
                        "url": video_uri,
                        "resolution": "low",
                        "fps": 2,
                        "start_offset": "0s",
                        "end_offset": "5s",
                    },
                },
            ],
            Q_VIDEO,
            {
                "state_blocks": [
                    {"type": "text", "sample": "attached video"},
                    {
                        "type": "video_url",
                        "video_url": {
                            "url_encoding": "data_uri_base64",
                            "resolution": "low",
                            "fps": 2,
                            "start_offset": "0s",
                            "end_offset": "5s",
                        },
                        "data_bytes": video_bytes,
                    },
                ],
                "question_ids": sorted(Q_VIDEO.keys()),
            },
            out_dir,
        ),
    )

    # --- PDF ----------------------------------------------------------------
    pdf_bytes = make_probe_pdf()
    pdf_b64 = base64.b64encode(pdf_bytes).decode("ascii")
    pdf_file = {
        "type": "file",
        "file": {
            "filename": "probe.pdf",
            "file_data": f"data:application/pdf;base64,{pdf_b64}",
        },
    }
    pdf_text = "Answer the questions about the attached PDF document."
    pdf_summary_base = {
        "state_blocks": [
            {"type": "text", "sample": "attached PDF document"},
            {
                "type": "file",
                "file": {
                    "filename": "probe.pdf",
                    "file_data_encoding": "data_uri_base64",
                },
                "data_bytes": len(pdf_bytes),
                "pages": 2,
            },
        ],
        "question_ids": sorted(Q_PDF.keys()),
    }
    record(
        "pdf_basic",
        call_openrouter(
            api_key,
            base_url,
            "pdf_basic",
            "systemone",
            [pdf_text, pdf_file],
            Q_PDF,
            pdf_summary_base,
            out_dir,
        ),
    )
    summary_page_options = {
        **pdf_summary_base,
        "state_blocks": [
            {"type": "text", "sample": "attached PDF document"},
            {
                "type": "file",
                "file": {
                    "filename": "probe.pdf",
                    "file_data_encoding": "data_uri_base64",
                },
                "page_options": {"content_layers": ["page_text"]},
                "data_bytes": len(pdf_bytes),
                "pages": 2,
            },
        ],
    }
    record(
        "pdf_page_options_top",
        call_openrouter(
            api_key,
            base_url,
            "pdf_page_options_top",
            "systemone",
            [
                pdf_text,
                {
                    **pdf_file,
                    "page_options": {"content_layers": ["page_text"]},
                },
            ],
            Q_PDF,
            summary_page_options,
            out_dir,
        ),
    )
    summary_pdf_resolution = {
        **pdf_summary_base,
        "state_blocks": [
            {"type": "text", "sample": "attached PDF document"},
            {
                "type": "file",
                "file": {
                    "filename": "probe.pdf",
                    "file_data_encoding": "data_uri_base64",
                },
                "resolution": "low",
                "data_bytes": len(pdf_bytes),
                "pages": 2,
            },
        ],
    }
    record(
        "pdf_resolution_low",
        call_openrouter(
            api_key,
            base_url,
            "pdf_resolution_low",
            "systemone",
            [
                pdf_text,
                {
                    **pdf_file,
                    "resolution": "low",
                },
            ],
            Q_PDF,
            summary_pdf_resolution,
            out_dir,
        ),
    )

    print("\nSummary:", summary_path.name)
    print(
        "Totals:",
        json.dumps(summary.get("totals", {}), ensure_ascii=False),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
