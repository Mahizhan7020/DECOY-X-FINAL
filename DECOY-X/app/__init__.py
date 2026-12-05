"""DECOY-X monitor application factory."""
from __future__ import annotations

import logging
from typing import Any, Mapping

from flask import Flask, Response, jsonify, request
from flask_socketio import SocketIO

from .config import Config

logger = logging.getLogger(__name__)

socketio = SocketIO(async_mode="threading", cors_allowed_origins=[])

STRICT_CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "connect-src 'self' ws: wss:; "
    "font-src 'self'; "
    "form-action 'self'; "
    "object-src 'none'; "
    "frame-ancestors 'none'; "
    "base-uri 'none'"
)


def _cors_origins(raw: str) -> list[str]:
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def create_app(test_config: Mapping[str, Any] | None = None) -> Flask:
    """Create and configure the Flask + Socket.IO application."""
    app = Flask(__name__)
    app.config.from_object(Config)
    app.config["MAX_CONTENT_LENGTH"] = 64 * 1024
    if test_config:
        app.config.update(test_config)

    db_path = str(app.config["DB_PATH"])
    from . import auth, db, lifecycle

    db.set_db_path(db_path)
    with app.app_context():
        db.init_db()
        auth.bootstrap_admin(app.config)

    if not app.testing:
        if app.config.get("SECRET_KEY_GENERATED") and app.config["SECRET_KEY"] == Config.SECRET_KEY:
            logger.warning("SECRET_KEY was not set; using an ephemeral random key for this run.")
        if app.config.get("INGEST_KEY_GENERATED") and app.config["INGEST_KEY"] == Config.INGEST_KEY:
            logger.warning("INGEST_KEY was not set; using an ephemeral random key for this run.")

    from .admin import bp as admin_bp
    from .routes import bp as main_bp

    app.register_blueprint(main_bp)
    app.register_blueprint(auth.bp)
    app.register_blueprint(admin_bp)

    allowed_origins = _cors_origins(str(app.config.get("SOCKETIO_CORS_ORIGINS", "")))
    socketio.init_app(app, cors_allowed_origins=allowed_origins)

    @app.after_request
    def apply_security_headers(response: Response) -> Response:
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        response.headers.setdefault("Content-Security-Policy", STRICT_CSP)
        response.headers.setdefault(
            "Permissions-Policy",
            "geolocation=(), microphone=(), camera=(), payment=()",
        )
        if app.config.get("SESSION_COOKIE_SECURE"):
            response.headers.setdefault(
                "Strict-Transport-Security",
                "max-age=31536000; includeSubDomains",
            )
        if request.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    @app.errorhandler(400)
    def handle_bad_request(_exc: Exception) -> tuple[Response, int]:
        return jsonify(error="bad request"), 400

    @app.errorhandler(404)
    def handle_not_found(_exc: Exception) -> tuple[Response, int]:
        return jsonify(error="not found"), 404

    @app.errorhandler(405)
    def handle_method_not_allowed(_exc: Exception) -> tuple[Response, int]:
        return jsonify(error="method not allowed"), 405

    @app.errorhandler(413)
    def handle_payload_too_large(_exc: Exception) -> tuple[Response, int]:
        return jsonify(error="payload too large"), 413

    if not app.testing and int(app.config.get("IDLE_BURN_MIN", 0)) > 0:
        def idle_sweeper() -> None:
            while True:
                socketio.sleep(30)
                with app.app_context():
                    try:
                        lifecycle.idle_sweep(app.config)
                    except Exception:
                        logger.exception("Idle decoy sweep encountered an error")

        socketio.start_background_task(idle_sweeper)

    return app
