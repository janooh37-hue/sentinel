"""Bilingual capability metadata for API, request, and notification consumers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from sqlalchemy.orm import Session

from app.core.classifications import CLASSIFICATIONS, get_classification
from app.core.form_kind import OTHER_SERVICE_ID, SERVICE_IDS
from app.core.permissions import (
    CAPABILITIES,
    CATEGORY_CAP_PREFIX,
    OPT_IN_SERVICE_IDS,
    ROLE_DEFAULTS,
    ROLE_DYNAMIC_DEFAULTS,
    SERVICE_CAP_PREFIX,
    SERVICE_RECORDS_CAP_PREFIX,
    WRITE_CATEGORY_CAP_PREFIX,
    Capability,
)
from app.core.record_categories import SERVICE_RECORD_CATEGORY
from app.core.scoped_roles import SCOPED_ROLES

_ROLE_ORDER: Final[tuple[str, ...]] = (
    "operator",
    "manager",
    "admin",
    "inmate_reporter",
    "fleet_reporter",
    "correspondent",
)
_SERVICE_IDS: Final[tuple[str, ...]] = (*SERVICE_IDS, OTHER_SERVICE_ID)


@dataclass(frozen=True, slots=True)
class CapabilityCatalogEntry:
    """One capability's display metadata and request policy."""

    id: str
    domain: str
    label_en: str
    label_ar: str | None
    description_en: str
    description_ar: str | None
    sensitive: bool
    requestable: bool
    default_roles: tuple[str, ...]


def _static_entry(capability: Capability) -> CapabilityCatalogEntry:
    return CapabilityCatalogEntry(
        id=capability.id,
        domain=capability.domain,
        label_en=capability.label_en,
        label_ar=capability.label_ar,
        description_en=capability.description_en,
        description_ar=capability.description_ar,
        sensitive=capability.sensitive,
        requestable=capability.requestable,
        default_roles=tuple(role for role in _ROLE_ORDER if capability.id in ROLE_DEFAULTS[role]),
    )


_STATIC_BY_ID: Final[dict[str, CapabilityCatalogEntry]] = {
    capability.id: _static_entry(capability) for capability in CAPABILITIES
}


def _service_names(service_id: str) -> tuple[str, str | None]:
    if service_id == OTHER_SERVICE_ID:
        return "Other", "أخرى"

    # Reuse the existing cached metadata authority directly. Importing
    # template_service would also calculate signing, DOCX-code, and notification
    # properties that the capability catalog neither owns nor needs.
    from app.services.document_service import load_fields_meta

    metadata = load_fields_meta().get(service_id, {})
    label_en = str(metadata.get("name_en") or service_id).strip() or service_id
    label_ar = str(metadata.get("name_ar") or "").strip() or None
    return label_en, label_ar


def _dynamic_default_roles(capability_id: str) -> tuple[str, ...]:
    """Mirror implicit service/category grants, including opt-in HR forms, each
    scoped role's fixed service ceiling and a role's own narrower set."""
    service_id = capability_id.removeprefix(SERVICE_CAP_PREFIX).removeprefix(
        SERVICE_RECORDS_CAP_PREFIX
    )
    roles: tuple[str, ...] = (
        ("admin",) if service_id in OPT_IN_SERVICE_IDS else ("operator", "manager", "admin")
    )
    for role in _ROLE_ORDER:
        held = ROLE_DEFAULTS[role] if role in SCOPED_ROLES else ROLE_DYNAMIC_DEFAULTS.get(role)
        if held is not None and capability_id in held:
            roles = (*roles, role)
    return roles


def _service_entries(service_id: str) -> tuple[CapabilityCatalogEntry, ...]:
    label_en, label_ar = _service_names(service_id)
    service_cap = f"{SERVICE_CAP_PREFIX}{service_id}"
    records_cap = f"{SERVICE_RECORDS_CAP_PREFIX}{service_id}"
    return (
        CapabilityCatalogEntry(
            id=service_cap,
            domain="services",
            label_en=label_en,
            label_ar=label_ar,
            description_en=f"Create {label_en} records.",
            description_ar=f"إنشاء سجلات {label_ar}." if label_ar else None,
            sensitive=False,
            requestable=True,
            default_roles=_dynamic_default_roles(service_cap),
        ),
        CapabilityCatalogEntry(
            id=records_cap,
            domain="books",
            label_en=f"Records: {label_en}",
            label_ar=f"السجلات: {label_ar}" if label_ar else None,
            description_en=f"View {label_en} records.",
            description_ar=f"عرض سجلات {label_ar}." if label_ar else None,
            sensitive=False,
            requestable=True,
            default_roles=_dynamic_default_roles(records_cap),
        ),
    )


def _category_entry(
    category_id: str, name_en: str | None, name_ar: str | None
) -> CapabilityCatalogEntry:
    capability_id = f"{CATEGORY_CAP_PREFIX}{category_id}"
    label_en = (name_en or "").strip() or capability_id
    label_ar = (name_ar or "").strip() or None
    names = [
        _service_names(service_id)
        for service_id, code in SERVICE_RECORD_CATEGORY.items()
        if code == category_id
    ]
    description_en = (
        f"Covers records from: {', '.join(name_en for name_en, _ in names)}."
        if names
        else f"View records in {label_en}."
    )
    # A service without an Arabic name keeps its English name in the list rather
    # than hiding which services the category covers from Arabic readers.
    description_ar = (
        f"يشمل سجلات: {'، '.join(name_ar or name_en for name_en, name_ar in names)}."
        if names
        else f"عرض السجلات ضمن {label_ar}."
        if label_ar
        else None
    )
    return CapabilityCatalogEntry(
        id=capability_id,
        domain="categories",
        label_en=label_en,
        label_ar=label_ar,
        description_en=description_en,
        description_ar=description_ar,
        sensitive=False,
        requestable=True,
        default_roles=_dynamic_default_roles(capability_id),
    )


def _write_category_entry(
    category_id: str, name_en: str, name_ar: str | None
) -> CapabilityCatalogEntry:
    capability_id = f"{WRITE_CATEGORY_CAP_PREFIX}{category_id}"
    return CapabilityCatalogEntry(
        id=capability_id,
        domain="write_categories",
        label_en=f"Write in {name_en}",
        label_ar=f"الكتابة ضمن {name_ar}" if name_ar else None,
        description_en=f"Write General Books in {name_en}.",
        description_ar=f"كتابة الكتب العامة ضمن {name_ar}." if name_ar else None,
        sensitive=False,
        requestable=True,
        default_roles=_dynamic_default_roles(capability_id),
    )


def list_catalog(db: Session) -> tuple[CapabilityCatalogEntry, ...]:
    """Return the complete catalog in stable presentation order."""
    static = tuple(_STATIC_BY_ID[capability.id] for capability in CAPABILITIES)
    services = tuple(entry for service_id in _SERVICE_IDS for entry in _service_entries(service_id))
    classifications = tuple(
        _category_entry(classification.code, classification.name_en, classification.name_ar)
        for classification in CLASSIFICATIONS
    )
    write_categories = tuple(
        _write_category_entry(classification.code, classification.name_en, classification.name_ar)
        for classification in CLASSIFICATIONS
    )
    return (*static, *services, *classifications, *write_categories)


def get_catalog_entry(db: Session, capability_id: str) -> CapabilityCatalogEntry | None:
    """Resolve one static, service, or current category capability."""
    static = _STATIC_BY_ID.get(capability_id)
    if static is not None:
        return static

    if capability_id.startswith(SERVICE_RECORDS_CAP_PREFIX):
        service_id = capability_id.removeprefix(SERVICE_RECORDS_CAP_PREFIX)
        if service_id in _SERVICE_IDS:
            return _service_entries(service_id)[1]
        return None

    if capability_id.startswith(SERVICE_CAP_PREFIX):
        service_id = capability_id.removeprefix(SERVICE_CAP_PREFIX)
        if service_id in _SERVICE_IDS:
            return _service_entries(service_id)[0]
        return None

    if capability_id.startswith(CATEGORY_CAP_PREFIX):
        category_id = capability_id.removeprefix(CATEGORY_CAP_PREFIX)
        classification = get_classification(category_id)
        if classification is not None:
            return _category_entry(
                classification.code, classification.name_en, classification.name_ar
            )
        return None

    if capability_id.startswith(WRITE_CATEGORY_CAP_PREFIX):
        classification = get_classification(capability_id.removeprefix(WRITE_CATEGORY_CAP_PREFIX))
        if classification is not None:
            return _write_category_entry(
                classification.code, classification.name_en, classification.name_ar
            )
        return None

    return None


__all__ = ["CapabilityCatalogEntry", "get_catalog_entry", "list_catalog"]
