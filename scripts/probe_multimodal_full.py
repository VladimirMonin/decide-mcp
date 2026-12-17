#!/usr/bin/env python3
"""Step 0 [PAID] multimodal probe for native Google Decisions API (v1beta).

Checks not-yet-verified multimodal request shapes: mixed text + per-part image
resolutions, video windows through the Files API, PDF page_options, remote
HTTPS / YouTube URLs, raw audio/l16, and expected ultra_high rejections.

No production code is changed. The script never prints or stores API keys,
Authorization headers, raw base64, or personal file paths. Sanitized raw
responses and a summary are written to artifacts/ (ignored by git).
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
import wave
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from google import genai
from google.genai import types

try:
    from google.genai import __version__ as sdk_version
except Exception:  # pragma: no cover
    sdk_version = "unknown"

MODEL = "gemini-decision-2"
API_VERSION = "v1beta"
DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com"
INPUT_USD_PER_1M = 0.10
OUTPUT_USD_PER_1M = 0.0

PUBLIC_IMAGE_URL = (
    "https://storage.googleapis.com/generativeai-downloads/images/scones.jpg"
)
PUBLIC_YOUTUBE_URL = "https://www.youtube.com/watch?v=jNQXAC9IVRw"
VIDEO_DISPLAY_NAME = "decide-mcp-mm-probe-video-20261217"

Q_IMAGE = {
    "has_person": {
        "type": "noul",
        "instructions": "Does the image show a person?",
    },
    "wearing_hat": {
        "type": "noul",
        "instructions": "Is the person wearing a hat?",
    },
}

Q_VIDEO = {
    "contains_visual_content": {
        "type": "noul",
        "instructions": "Does this video segment contain visual frames with recognizable content?",
    },
    "contains_audio": {
        "type": "noul",
        "instructions": "Does this video segment contain an audio track with sound?",
    },
}

Q_PDF = {
    "mentions_paid": {
        "type": "noul",
        "instructions": "Does the document state that the invoice status is paid?",
    },
    "has_blue_rectangle": {
        "type": "noul",
        "instructions": "Does the document contain a blue rectangle?",
    },
}

Q_AUDIO = {
    "contains_speech": {
        "type": "noul",
        "instructions": "Does the audio contain speech?",
    },
}

Q_URL_IMAGE = {
    "contains_food": {
        "type": "noul",
        "instructions": "Does the image contain food such as cookies or scones?",
    },
}

Q_YOUTUBE = {
    "has_visual_content": {
        "type": "noul",
        "instructions": "Does the video segment contain any visual content?",
    },
}

ALL_PROBES = (
    "mixed_text_images",
    "image_low",
    "image_medium",
    "image_high",
    "image_ultra_high",
    "video_windows",
    "pdf_page_options",
    "url_image",
    "url_youtube",
    "audio_l16",
)


def configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:
                pass


def load_dotenv_values(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
            value = value[1:-1]
        values[key] = value
    return values


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def safe_endpoint(url: str) -> str:
    parsed = urlsplit(url)
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"


def b64_file(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def sanitize_text(text: str, api_key: str) -> str:
    if api_key:
        text = text.replace(api_key, "<redacted>")
    return text


def parse_json_text(text: str | None) -> Any:
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        return {"raw_text": text[:4000]}


def observe_answers(raw_json: Any) -> dict[str, Any]:
    if not isinstance(raw_json, dict):
        return {}
    answers = raw_json.get("answers")
    if not isinstance(answers, dict):
        return {}
    observations: dict[str, Any] = {}
    for qid, answer in answers.items():
        if not isinstance(answer, dict):
            continue
        kind = answer.get("type")
        rec: dict[str, Any] = {"type": kind}
        if kind == "noul":
            value = answer.get("noul")
            rec["noul"] = value
            if isinstance(value, (int, float)):
                rec["noul_in_0_1"] = 0.0 <= value <= 1.0
            rec["confidence"] = answer.get("confidence")
        elif kind == "choice":
            rec["choice"] = answer.get("choice")
            rec["probabilities"] = answer.get("probabilities")
            rec["confidence"] = answer.get("confidence")
        elif kind == "score":
            rec["score"] = answer.get("score")
            rec["probabilities"] = answer.get("probabilities")
            rec["legend"] = answer.get("legend")
            rec["confidence"] = answer.get("confidence")
        observations[qid] = rec
    return observations


def call_decision_rest(
    api_key: str,
    base_url: str,
    probe_name: str,
    input_payload: Any,
    questions: dict[str, Any],
    request_summary: dict[str, Any],
    out_dir: Path,
) -> dict[str, Any]:
    url = f"{base_url}/{API_VERSION}/decisions"
    body = {
        "model": MODEL,
        "input": input_payload,
        "questions": questions,
    }
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "x-goog-api-key": api_key,
        },
    )
    print(
        f"[PAID] probe={probe_name} model={MODEL} api_version={API_VERSION}",
        flush=True,
    )
    started = time.perf_counter()
    status: int | None = None
    raw_text = ""
    error_type: str | None = None
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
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
    parsed = parse_json_text(raw_text)
    write_json(out_dir / "raw" / f"{probe_name}.json", parsed)

    result: dict[str, Any] = {
        "probe": probe_name,
        "status": status,
        "ok": status is not None and 200 <= status < 300,
        "latency_ms": latency_ms,
        "endpoint": safe_endpoint(url),
        "request": request_summary,
        "response_fields": sorted(parsed.keys()) if isinstance(parsed, dict) else [],
        "usage": parsed.get("usage") if isinstance(parsed, dict) else None,
        "response_model": parsed.get("model") if isinstance(parsed, dict) else None,
        "answers": parsed.get("answers") if isinstance(parsed, dict) else None,
        "observations": observe_answers(parsed),
    }
    if error_type is not None:
        result["error_type"] = error_type
    if not result["ok"]:
        result["error"] = parsed if parsed is not None else {"raw_text": raw_text[:2000]}
    write_json(out_dir / "probes" / f"{probe_name}.json", result)

    usage = result.get("usage")
    tokens = usage.get("total_input_tokens") if isinstance(usage, dict) else None
    if result["ok"]:
        print(
            f"{probe_name}: HTTP {status} · {latency_ms} ms · input_tokens={tokens}",
            flush=True,
        )
    else:
        error_code = None
        if isinstance(parsed, dict):
            err = parsed.get("error")
            if isinstance(err, dict):
                error_code = err.get("code")
        print(
            f"{probe_name}: HTTP {status} FAIL · {latency_ms} ms · error_code={error_code}",
            flush=True,
        )
    return result


def wait_for_file_active(
    client: genai.Client, uploaded: types.File, timeout_s: float = 60.0
) -> types.File:
    file_obj = uploaded
    deadline = time.monotonic() + timeout_s
    while True:
        state_name = getattr(file_obj.state, "name", None) or str(file_obj.state)
        if state_name == "ACTIVE":
            return file_obj
        if state_name == "FAILED":
            raise RuntimeError("Files API upload entered FAILED state")
        if time.monotonic() >= deadline:
            raise TimeoutError(
                f"Files API file not ACTIVE after {timeout_s}s: {state_name}"
            )
        time.sleep(1.0)
        file_obj = client.files.get(name=file_obj.name)


def make_probe_pdf() -> bytes:
    """Create a minimal valid two-page PDF with text and a blue rectangle."""
    pages = [
        (
            "Decide core multimodal PDF probe",
            "Invoice 2026-12-17. Total amount 42 USD. Status: paid.",
        ),
        (
            "Second page",
            "Delivery confirmed. Reference code PDF-2.",
        ),
    ]
    objects: list[bytes] = []

    def add_object(payload: bytes) -> int:
        objects.append(payload)
        return len(objects)

    catalog_id = add_object(b"")
    pages_id = add_object(b"")
    font_id = add_object(
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    )
    page_ids: list[int] = []

    def escape_pdf(text: str) -> str:
        return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    for page_index, lines in enumerate(pages):
        commands = [
            "BT /F1 14 Tf 36 165 Td "
            f"({escape_pdf(lines[0])}) Tj ET",
            "BT /F1 11 Tf 36 143 Td "
            f"({escape_pdf(lines[1])}) Tj ET",
        ]
        if page_index == 0:
            commands.extend(
                [
                    "0.2 0.4 0.8 rg",
                    "36 40 90 45 re f",
                    "BT /F1 9 Tf 140 55 Td (Blue rectangle) Tj ET",
                ]
            )
        stream = ("\n".join(commands) + "\n").encode("latin-1")
        content_id = add_object(
            f"<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"endstream"
        )
        page_id = add_object(
            (
                "<< /Type /Page /Parent {pages} 0 R /MediaBox [0 0 300 200] "
                "/Resources << /Font << /F1 {font} 0 R >> >> "
                "/Contents {content} 0 R >>"
            ).format(pages=pages_id, font=font_id, content=content_id).encode(
                "ascii"
            )
        )
        page_ids.append(page_id)

    objects[catalog_id - 1] = (
        f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")
    )
    objects[pages_id - 1] = (
        f"<< /Type /Pages /Kids ["
        + " ".join(f"{pid} 0 R" for pid in page_ids)
        + f"] /Count {len(page_ids)} >>"
    ).encode("ascii")

    output = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(output))
        output.extend(f"{index} 0 obj\n".encode("ascii"))
        output.extend(obj)
        output.extend(b"\nendobj\n")
    xref_offset = len(output)
    output.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    output.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        output.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    output.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\n"
            f"startxref\n{xref_offset}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(output)


def extract_query_usage(usage: Any) -> dict[str, Any]:
    if not isinstance(usage, dict):
        return {}
    return {
        "total_input_tokens": usage.get("total_input_tokens"),
        "total_output_tokens": usage.get("total_output_tokens"),
        "input_tokens_by_modality": usage.get("input_tokens_by_modality"),
    }


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out-dir", default="artifacts/gemini-d2-mm-probe"
    )
    parser.add_argument("--media-dir", default="artifacts/gemini-d2-probe")
    parser.add_argument("--video", default=None)
    parser.add_argument("--frame", default=None)
    parser.add_argument("--audio", default=None)
    parser.add_argument(
        "--only",
        default=",".join(ALL_PROBES),
        help=f"comma-separated probes: {','.join(ALL_PROBES)}",
    )
    args = parser.parse_args(argv)

    probes = [item.strip() for item in args.only.split(",") if item.strip()]
    unknown = [item for item in probes if item not in ALL_PROBES]
    if unknown:
        parser.error(f"unknown probes: {', '.join(unknown)}")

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
        os.environ.get("GEMINI_API_KEY")
        or env_values.get("GEMINI_API_KEY")
        or ""
    ).strip()
    if not api_key:
        print("GEMINI_API_KEY is not set in .env or environment", file=sys.stderr)
        return 2
    base_url = (
        os.environ.get("GEMINI_BASE_URL")
        or env_values.get("GEMINI_BASE_URL")
        or DEFAULT_BASE_URL
    ).strip().rstrip("/")

    for label, path in (("frame", frame_path), ("audio", audio_path)):
        if not path.is_file():
            print(f"missing {label} artifact: {path.name}", file=sys.stderr)
            return 2
    if "video_windows" in probes and not video_path.is_file():
        print("missing video artifact: source.mp4", file=sys.stderr)
        return 2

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
            "provider": "google",
            "model": MODEL,
            "api_version": API_VERSION,
            "sdk": {
                "package": "google-genai",
                "version": sdk_version,
                "api_version": API_VERSION,
            },
            "pricing_usd_per_1m": {
                "input": INPUT_USD_PER_1M,
                "output": OUTPUT_USD_PER_1M,
            },
            "note_cost": (
                "Native Decisions API returns usage tokens but no cost field; "
                "estimated cost uses $0.10/1M input, $0 output."
            ),
            "updated_at": datetime.now(timezone.utc).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            ),
        }
    )
    summary.setdefault("probes", {})
    summary.setdefault("groups", {})

    def save_summary() -> None:
        total_in = 0
        total_out = 0
        by_modality: dict[str, int] = {}
        for probe in summary.get("probes", {}).values():
            usage = probe.get("usage") if isinstance(probe, dict) else None
            if not isinstance(usage, dict):
                continue
            value_in = usage.get("total_input_tokens")
            value_out = usage.get("total_output_tokens")
            if isinstance(value_out, int):
                total_out += value_out
            if isinstance(value_in, int):
                total_in += value_in
            modalities = usage.get("input_tokens_by_modality")
            if isinstance(modalities, list):
                for row in modalities:
                    if not isinstance(row, dict):
                        continue
                    modality = row.get("modality")
                    tokens = row.get("tokens")
                    if isinstance(modality, str) and isinstance(tokens, int):
                        by_modality[modality] = (
                            by_modality.get(modality, 0) + tokens
                        )
        summary["totals"] = {
            "total_input_tokens": total_in,
            "total_output_tokens": total_out,
            "input_tokens_by_modality": [
                {"modality": key, "tokens": by_modality[key]}
                for key in sorted(by_modality)
            ],
            "estimated_cost_usd": round(
                total_in / 1_000_000 * INPUT_USD_PER_1M
                + total_out / 1_000_000 * OUTPUT_USD_PER_1M,
                8,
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

    image_data = b64_file(frame_path)
    json_image_bytes = frame_path.stat().st_size

    def image_block(resolution: str) -> dict[str, Any]:
        return {
            "type": "image",
            "data": image_data,
            "mime_type": "image/png",
            "resolution": resolution,
        }

    def image_summary(resolution: str) -> dict[str, Any]:
        return {
            "type": "image",
            "mime_type": "image/png",
            "resolution": resolution,
            "data_encoding": "inline_base64",
            "data_bytes": json_image_bytes,
        }

    if "mixed_text_images" in probes:
        payload = [
            {
                "type": "text",
                "text": (
                    "Answer the questions about the attached images. "
                    "Both images show the same frame at different resolutions."
                ),
            },
            image_block("low"),
            image_block("ultra_high"),
        ]
        result = call_decision_rest(
            api_key,
            base_url,
            "mixed_text_images_low_ultra",
            payload,
            Q_IMAGE,
            {
                "input_blocks": [
                    {"type": "text", "sample": "same frame at different resolutions"},
                    image_summary("low"),
                    image_summary("ultra_high"),
                ],
                "question_ids": sorted(Q_IMAGE.keys()),
            },
            out_dir,
        )
        record("mixed_text_images", result)

    for resolution in ("low", "medium", "high", "ultra_high"):
        probe_key = f"image_{resolution}"
        if probe_key not in probes:
            continue
        payload = [
            {
                "type": "text",
                "text": "Answer the questions about the attached image.",
            },
            image_block(resolution),
        ]
        result = call_decision_rest(
            api_key,
            base_url,
            probe_key,
            payload,
            Q_IMAGE,
            {
                "input_blocks": [
                    {"type": "text", "sample": "attached image"},
                    image_summary(resolution),
                ],
                "question_ids": sorted(Q_IMAGE.keys()),
            },
            out_dir,
        )
        record(probe_key, result)

    if "video_windows" in probes:
        client = genai.Client(
            api_key=api_key,
            http_options=types.HttpOptions(
                api_version=API_VERSION,
                base_url=base_url,
            ),
        )
        files_api: dict[str, Any] = {"upload_attempted": True}
        uploaded: types.File | None = None
        try:
            print(
                f"[PAID] probe=video_windows model={MODEL} "
                "(Files API upload then decisions)",
                flush=True,
            )
            upload_started = time.perf_counter()
            uploaded = client.files.upload(
                file=str(video_path),
                config=types.UploadFileConfig(
                    mime_type="video/mp4",
                    display_name=VIDEO_DISPLAY_NAME,
                ),
            )
            files_api["upload_latency_ms"] = round(
                (time.perf_counter() - upload_started) * 1000, 1
            )
            uploaded = wait_for_file_active(client, uploaded)
            state_name = (
                getattr(uploaded.state, "name", None) or str(uploaded.state)
            )
            files_api.update(
                {
                    "uploaded": True,
                    "state": state_name,
                    "mime_type": uploaded.mime_type,
                    "size_bytes": uploaded.size_bytes,
                    "has_uri": bool(uploaded.uri),
                }
            )
            if not uploaded.uri:
                raise RuntimeError("Files API response did not contain uri")

            video_cases = [
                (
                    "video_window_0_5_low",
                    "low",
                    {
                        "type": "static",
                        "fps": 2,
                        "start_offset": "0s",
                        "end_offset": "5s",
                        "content_layers": ["frames", "audio"],
                    },
                    Q_VIDEO,
                ),
                (
                    "video_window_5_10_high",
                    "high",
                    {
                        "type": "static",
                        "fps": 1,
                        "start_offset": "5s",
                        "end_offset": "10s",
                        "content_layers": ["frames", "audio"],
                    },
                    Q_VIDEO,
                ),
                (
                    "video_ultra_high_error",
                    "ultra_high",
                    {
                        "type": "static",
                        "fps": 1,
                        "start_offset": "0s",
                        "end_offset": "1s",
                        "content_layers": ["frames"],
                    },
                    Q_VIDEO,
                ),
            ]
            for probe_name, resolution, processing, questions in video_cases:
                payload = [
                    {
                        "type": "text",
                        "text": "Answer the questions about the attached video segment.",
                    },
                    {
                        "type": "video",
                        "uri": uploaded.uri,
                        "mime_type": "video/mp4",
                        "resolution": resolution,
                        "processing": processing,
                    },
                ]
                result = call_decision_rest(
                    api_key,
                    base_url,
                    probe_name,
                    payload,
                    questions,
                    {
                        "input_blocks": [
                            {"type": "text", "sample": "attached video segment"},
                            {
                                "type": "video",
                                "uri": "<redacted Files API uri>",
                                "mime_type": "video/mp4",
                                "resolution": resolution,
                                "processing": processing,
                            },
                        ],
                        "question_ids": sorted(questions.keys()),
                    },
                    out_dir,
                )
                record(probe_name, result)
        except Exception as exc:
            files_api["setup_error"] = {
                "error_type": type(exc).__name__,
                "message": sanitize_text(str(exc), api_key)[:1000],
            }
            record(
                "video_windows_setup_error",
                {
                    "probe": "video_windows_setup_error",
                    "status": None,
                    "ok": False,
                    "endpoint": safe_endpoint(
                        f"{base_url}/{API_VERSION}/decisions"
                    ),
                    "request": {"probe_group": "video_windows"},
                    "response_fields": [],
                    "usage": None,
                    "response_model": None,
                    "answers": None,
                    "observations": {},
                    "error": files_api["setup_error"],
                },
            )
        finally:
            if uploaded is not None and getattr(uploaded, "name", None):
                delete_started = time.perf_counter()
                try:
                    client.files.delete(name=uploaded.name)
                    files_api["delete_ok"] = True
                except Exception as exc:
                    files_api["delete_ok"] = False
                    files_api["delete_error_type"] = type(exc).__name__
                files_api["delete_latency_ms"] = round(
                    (time.perf_counter() - delete_started) * 1000, 1
                )
                try:
                    client.files.get(name=uploaded.name)
                    files_api["delete_verified_gone"] = False
                except Exception as exc:
                    code = getattr(exc, "code", None) or getattr(
                        exc, "status_code", None
                    )
                    message = str(exc).lower()
                    files_api["delete_verified_gone"] = bool(
                        code in (403, 404)
                        or "not_found" in message
                        or "not found" in message
                        or "may not exist" in message
                        or "permission_denied" in message
                    )
                    files_api["delete_verify_error_type"] = type(exc).__name__
                try:
                    listed = list(client.files.list())
                    matches = sum(
                        1
                        for item in listed
                        if getattr(item, "display_name", None)
                        == VIDEO_DISPLAY_NAME
                    )
                    files_api["files_list_after_delete"] = {
                        "total_files": len(listed),
                        "probe_video_matches": matches,
                    }
                except Exception as exc:
                    files_api[
                        "files_list_after_delete_error_type"
                    ] = type(exc).__name__
            summary["groups"]["video_files_api"] = files_api
            save_summary()

    if "pdf_page_options" in probes:
        pdf_bytes = make_probe_pdf()
        pdf_b64 = base64.b64encode(pdf_bytes).decode("ascii")
        (out_dir / "probe.pdf").write_bytes(pdf_bytes)
        pdf_cases = [
            (
                "pdf_both_low",
                "low",
                ["page_image", "page_text"],
            ),
            (
                "pdf_image_low",
                "low",
                ["page_image"],
            ),
            (
                "pdf_text_low",
                "low",
                ["page_text"],
            ),
            (
                "pdf_both_medium",
                "medium",
                ["page_image", "page_text"],
            ),
            (
                "pdf_both_high",
                "high",
                ["page_image", "page_text"],
            ),
            (
                "pdf_ultra_high_error",
                "ultra_high",
                ["page_image", "page_text"],
            ),
        ]
        for probe_name, resolution, layers in pdf_cases:
            processing = {
                "type": "static",
                "page_options": {"content_layers": layers},
            }
            payload = [
                {
                    "type": "text",
                    "text": "Answer the questions about the attached PDF document.",
                },
                {
                    "type": "document",
                    "data": pdf_b64,
                    "mime_type": "application/pdf",
                    "resolution": resolution,
                    "processing": processing,
                },
            ]
            result = call_decision_rest(
                api_key,
                base_url,
                probe_name,
                payload,
                Q_PDF,
                {
                    "input_blocks": [
                        {"type": "text", "sample": "attached PDF document"},
                        {
                            "type": "document",
                            "mime_type": "application/pdf",
                            "resolution": resolution,
                            "processing": processing,
                            "data_encoding": "inline_base64",
                            "data_bytes": len(pdf_bytes),
                            "pages": 2,
                        },
                    ],
                    "question_ids": sorted(Q_PDF.keys()),
                },
                out_dir,
            )
            record(probe_name, result)

    if "url_image" in probes:
        payload = [
            {
                "type": "text",
                "text": "Answer the question about the image at the attached public HTTPS URL.",
            },
            {
                "type": "image",
                "uri": PUBLIC_IMAGE_URL,
                "mime_type": "image/jpeg",
                "resolution": "low",
            },
        ]
        result = call_decision_rest(
            api_key,
            base_url,
            "url_image_https",
            payload,
            Q_URL_IMAGE,
            {
                "input_blocks": [
                    {"type": "text", "sample": "public HTTPS image URL"},
                    {
                        "type": "image",
                        "uri": PUBLIC_IMAGE_URL,
                        "mime_type": "image/jpeg",
                        "resolution": "low",
                    },
                ],
                "question_ids": sorted(Q_URL_IMAGE.keys()),
            },
            out_dir,
        )
        record("url_image_https", result)

    if "url_youtube" in probes:
        payload = [
            {
                "type": "text",
                "text": "Answer the question about the attached public YouTube video segment.",
            },
            {
                "type": "video",
                "uri": PUBLIC_YOUTUBE_URL,
                "resolution": "low",
                "processing": {
                    "type": "static",
                    "fps": 1,
                    "start_offset": "0s",
                    "end_offset": "5s",
                    "content_layers": ["frames", "audio"],
                },
            },
        ]
        result = call_decision_rest(
            api_key,
            base_url,
            "url_youtube_0_5",
            payload,
            Q_YOUTUBE,
            {
                "input_blocks": [
                    {"type": "text", "sample": "public YouTube video URL"},
                    {
                        "type": "video",
                        "uri": PUBLIC_YOUTUBE_URL,
                        "resolution": "low",
                        "processing": {
                            "type": "static",
                            "fps": 1,
                            "start_offset": "0s",
                            "end_offset": "5s",
                            "content_layers": ["frames", "audio"],
                        },
                    },
                ],
                "question_ids": sorted(Q_YOUTUBE.keys()),
            },
            out_dir,
        )
        record("url_youtube_0_5", result)

    if "audio_l16" in probes:
        with wave.open(str(audio_path), "rb") as wav_file:
            channels = wav_file.getnchannels()
            sample_rate = wav_file.getframerate()
            sample_width = wav_file.getsampwidth()
            frame_count = int(sample_rate * 2.0)
            raw_frames = wav_file.readframes(frame_count)
        # audio/l16 expects raw little-endian signed 16-bit PCM when width=2.
        if sample_width != 2:
            print(
                f"audio.wav sample width is {sample_width}, expected 2 for audio/l16",
                file=sys.stderr,
            )
            return 2
        l16_b64 = base64.b64encode(raw_frames).decode("ascii")
        payload = [
            {
                "type": "text",
                "text": "Answer the question about the attached raw audio segment.",
            },
            {
                "type": "audio",
                "data": l16_b64,
                "mime_type": "audio/l16",
                "sample_rate": sample_rate,
                "channels": channels,
            },
        ]
        result = call_decision_rest(
            api_key,
            base_url,
            "audio_l16_2s",
            payload,
            Q_AUDIO,
            {
                "input_blocks": [
                    {"type": "text", "sample": "attached raw audio segment"},
                    {
                        "type": "audio",
                        "mime_type": "audio/l16",
                        "sample_rate": sample_rate,
                        "channels": channels,
                        "data_encoding": "inline_base64",
                        "data_bytes": len(raw_frames),
                        "duration_sec": 2.0,
                    },
                ],
                "question_ids": sorted(Q_AUDIO.keys()),
            },
            out_dir,
        )
        record("audio_l16_2s", result)

    print("\nSummary:", summary_path.name)
    print(
        "Totals:",
        json.dumps(summary.get("totals", {}), ensure_ascii=False),
        flush=True,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
