import os
from dataclasses import dataclass


def _parse_bool(raw: str | None, default: bool = False) -> bool:
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class CareSettings:
    postgres_host: str
    postgres_port: int
    postgres_db: str
    postgres_user: str
    postgres_password: str
    postgres_ssl: bool
    database_url: str
    gateway_base_url: str
    gateway_api_key: str
    internal_service_secret: str
    support_alert_template_name: str
    llm_api_key: str
    llm_model: str
    llm_base_url: str
    schema_sql_path: str
    port: int = 8000
    dograh_base_url: str = "https://191-215-48-107.sslip.io"
    dograh_trigger_uuid: str = "5660e09b-4f6c-40ce-baf6-8303bda581cd"
    dograh_workflow_id: int = 1
    dograh_endpoint_mode: str = "test"
    dograh_api_key: str = ""

    @property
    def dsn(self) -> str:
        if self.database_url:
            return self.database_url
        sslmode = "require" if self.postgres_ssl else "disable"
        return (
            f"postgresql://{self.postgres_user}:{self.postgres_password}"
            f"@{self.postgres_host}:{self.postgres_port}/{self.postgres_db}?sslmode={sslmode}"
        )


def load_settings() -> CareSettings:
    return CareSettings(
        postgres_host=os.getenv("POSTGRES_HOST", "postgres").strip() or "postgres",
        postgres_port=int(os.getenv("POSTGRES_PORT", "5432") or 5432),
        postgres_db=os.getenv("POSTGRES_DB", "dispatch_callback").strip() or "dispatch_callback",
        postgres_user=os.getenv("POSTGRES_USER", "postgres").strip() or "postgres",
        postgres_password=os.getenv("POSTGRES_PASSWORD", "cb_pg_pass_2026"),
        postgres_ssl=_parse_bool(os.getenv("POSTGRES_SSL"), False),
        database_url=os.getenv("DATABASE_URL", "").strip(),
        gateway_base_url=os.getenv("GATEWAY_BASE_URL", "http://whatsapp-gateway:3000").rstrip("/"),
        gateway_api_key=os.getenv("GATEWAY_API_KEY", "").strip(),
        internal_service_secret=os.getenv("INTERNAL_SERVICE_SECRET", "").strip(),
        support_alert_template_name=os.getenv("SUPPORT_ALERT_TEMPLATE_NAME", "cb_support_alert_v1").strip() or "cb_support_alert_v1",
        llm_api_key=os.getenv("LLM_API_KEY", "").strip(),
        llm_model=os.getenv("LLM_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini",
        llm_base_url=os.getenv("LLM_BASE_URL", "https://api.openai.com/v1").rstrip("/"),
        dograh_base_url=os.getenv("DOGRAH_BASE_URL", "https://191-215-48-107.sslip.io").rstrip("/"),
        dograh_trigger_uuid=os.getenv("DOGRAH_TRIGGER_UUID", "5660e09b-4f6c-40ce-baf6-8303bda581cd").strip(),
        dograh_workflow_id=int(os.getenv("DOGRAH_WORKFLOW_ID", "1") or 1),
        dograh_endpoint_mode=(os.getenv("DOGRAH_ENDPOINT_MODE", "test").strip().lower() or "test"),
        dograh_api_key=os.getenv("DOGRAH_API_KEY", "").strip(),
        schema_sql_path=os.getenv("SCHEMA_SQL_PATH", "/app/sql/schema_and_fixes.sql").strip(),
        port=int(os.getenv("PORT", "8000") or 8000),
    )
