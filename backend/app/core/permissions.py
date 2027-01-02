"""Capability catalog + role-default presets — single source of truth.

Authorization is capability-based. A capability is a ``domain.action`` string
(e.g. ``settings.edit``). Roles (operator/manager/admin) are *presets*: each
maps to a default bundle of capabilities. An admin can then layer per-user
``grant``/``deny`` overrides on top (see ``services.perm_service``).

The admin role short-circuits to "all capabilities" so an admin can never lock
themselves out of user management.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final

from app.core.classifications import CLASSIFICATIONS
from app.core.form_kind import OTHER_SERVICE_ID, SERVICE_IDS
from app.core.roles import (
    ADMIN_ROLE,
    CORRESPONDENT_ROLE,
    FLEET_REPORTER_ROLE,
    INMATE_REPORTER_ROLE,
    MANAGER_ROLE,
    OPERATOR_ROLE,
)

SERVICE_CAP_PREFIX: Final[str] = "books.service."
SERVICE_RECORDS_CAP_PREFIX: Final[str] = "books.servicerecords."
CATEGORY_CAP_PREFIX: Final[str] = "books.category."
#: Limits what a person may WRITE as a General Book; seeing records is
#: ``books.category.*``. Granted by default, deny-only.
WRITE_CATEGORY_CAP_PREFIX: Final[str] = "books.writecategory."
#: Either one lets a person open papers. ``books.view`` browses the whole
#: register; ``books.ledger`` alone reaches only papers they wrote, received
#: or were assigned (``book_service``).
PAPER_ACCESS_CAPS: Final[tuple[str, ...]] = ("books.view", "books.ledger")
CLASSIFICATION_CATEGORY_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    f"{CATEGORY_CAP_PREFIX}{classification.code}" for classification in CLASSIFICATIONS
)
WRITE_CATEGORY_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    f"{WRITE_CATEGORY_CAP_PREFIX}{classification.code}" for classification in CLASSIFICATIONS
)
SERVICE_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    f"{SERVICE_CAP_PREFIX}{service_id}" for service_id in (*SERVICE_IDS, OTHER_SERVICE_ID)
)
SERVICE_RECORDS_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    f"{SERVICE_RECORDS_CAP_PREFIX}{service_id}" for service_id in (*SERVICE_IDS, OTHER_SERVICE_ID)
)

#: 2026-09-21 HR intake additions — 19 forms built from a PDF-only export
#: (no native Word originals yet, no branding/visual review). Their
#: ``books.service.*``/``books.servicerecords.*`` capabilities stay
#: RECOGNIZED (an admin can grant them; SERVICE_CAPABILITY_IDS/
#: SERVICE_RECORDS_CAPABILITY_IDS above still include them, so
#: perm_service.dynamic_capability_ids/denied_record_types treat them
#: normally) but are deliberately excluded from the auto-granted set below —
#: every non-admin starts denied for both creation and record visibility
#: until an admin opts them in. Remove an id here once its template is
#: reviewed and should join the default-granted set.
OPT_IN_SERVICE_IDS: Final[frozenset[str]] = frozenset(
    {
        "Manpower Requisition Form",
        "Employment Application Form",
        "Interview Assessment Form",
        "Employment Offer Letter",
        "Employee Performance Appraisal Form",
        "Employee Job Description",
        "Interview Scores Form",
        "Staff Attendance Form",
        "Leave Encashment Form",
        "Loan Request Form",
        "Employee Information Form",
        "Employee Exit Form",
        "Employee Exit Form – Project or Contract",  # noqa: RUF001
        "Salary Advance Request Form",
        "Breach of Discipline Form",
        "Promotion and Salary Increment Request Form",
        "Allowance Request Form",
        "Employee Overtime Form",
        "Expense Claim Form",
    }
)

#: Auto-granted subset of SERVICE_CAPABILITY_IDS/SERVICE_RECORDS_CAPABILITY_IDS
#: — every service EXCEPT the opt-in additions above. This is what
#: ``perm_service._role_and_dynamic_caps`` folds into every role's implicit
#: caps; the full (recognized) sets stay in SERVICE_CAPABILITY_IDS/
#: SERVICE_RECORDS_CAPABILITY_IDS for validation and deny-computation.
_AUTO_GRANTED_SERVICE_IDS: Final[tuple[str, ...]] = tuple(
    s for s in (*SERVICE_IDS, OTHER_SERVICE_ID) if s not in OPT_IN_SERVICE_IDS
)
AUTO_GRANTED_SERVICE_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    f"{SERVICE_CAP_PREFIX}{service_id}" for service_id in _AUTO_GRANTED_SERVICE_IDS
)
AUTO_GRANTED_SERVICE_RECORDS_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    f"{SERVICE_RECORDS_CAP_PREFIX}{service_id}" for service_id in _AUTO_GRANTED_SERVICE_IDS
)


@dataclass(frozen=True, slots=True)
class Capability:
    """Static capability metadata and request policy."""

    id: str
    domain: str
    label_en: str
    label_ar: str
    description_en: str
    description_ar: str
    sensitive: bool = False
    requestable: bool = True


# ─── Catalog ──────────────────────────────────────────────────────────────────
# Ordered by domain so the admin matrix can render collapsible domain groups.
# ``app.access`` is the baseline every signed-in user gets (dashboard, template
# field lists, managers list, system/info — the read-only chrome).

CAPABILITIES: Final[tuple[Capability, ...]] = (
    Capability(
        "inmate_statistics.review",
        "inmate_statistics",
        "Review inmate monthly reports",
        "مراجعة تقارير مخالفات النزلاء الشهرية",
        "Review an assigned monthly inmate report and select its approving manager.",
        "مراجعة تقرير مخالفات النزلاء الشهري المسند إليك واختيار المدير المعتمد.",
    ),
    Capability(
        "inmate_statistics.approve",
        "inmate_statistics",
        "Approve inmate monthly reports",
        "اعتماد تقارير مخالفات النزلاء الشهرية",
        "Approve an assigned reviewed report and close its month after month-end.",
        "اعتماد التقرير المراجع المسند إليك وإغلاق سجله بعد انتهاء الشهر.",
        sensitive=True,
        requestable=False,
    ),
    Capability(
        "app.access",
        "app",
        "Access the app",
        "الوصول إلى التطبيق",
        "Sign in and see the dashboard, document fields, and read-only chrome.",
        "تسجيل الدخول وعرض لوحة المعلومات وحقول المستندات والعناصر للقراءة فقط.",
    ),
    Capability(
        "employees.view",
        "employees",
        "View employees",
        "عرض الموظفين",
        "See the employee directory and individual employee records.",
        "عرض دليل الموظفين وسِجلاتهم الفردية.",
    ),
    Capability(
        "employees.create",
        "employees",
        "Create employees",
        "إضافة موظفين",
        "Add new employees to the directory.",
        "إضافة موظفين جدد إلى الدليل.",
    ),
    Capability(
        "employees.edit",
        "employees",
        "Edit employee profiles",
        "تعديل بيانات الموظفين",
        "Edit profiles, photos, signature, and passport data.",
        "تعديل البيانات والصور والتوقيع وبيانات جواز السفر.",
    ),
    Capability(
        "employees.change_id",
        "employees",
        "Change employee number",
        "تغيير رقم الموظف",
        "Correct an employee's G-number. Every linked record moves to the new number.",
        "تصحيح رقم الموظف. تنتقل جميع السجلات المرتبطة إلى الرقم الجديد.",
        sensitive=False,
        requestable=False,
    ),
    Capability(
        "employees.vault.manage",
        "employees",
        "Manage document vaults",
        "إدارة خزنة المستندات",
        "Upload and organise files inside employee vaults.",
        "رفع الملفات وتنظيمها داخل خزنة الموظف.",
    ),
    Capability(
        "employees.notify",
        "employees",
        "Notify employees",
        "إشعار الموظفين",
        "Send WhatsApp (with SMS fallback) confirmations to employees for leaves, duty resumptions, and violations.",
        "إرسال تأكيدات عبر واتساب (مع بديل الرسائل النصية) للإجازات واستئناف المناوبة والمخالفات.",
    ),
    Capability(
        "expiry.view",
        "expiry",
        "View expiry",
        "عرض انتهاء الصلاحية",
        "See the document-expiry board.",
        "عرض لوحة انتهاء صلاحية المستندات.",
    ),
    Capability(
        "leaves.view",
        "leaves",
        "View leaves",
        "عرض الإجازات",
        "See leave records and their status.",
        "عرض سِجلات الإجازات وحالتها.",
    ),
    Capability(
        "training.view",
        "training",
        "View training",
        "عرض الدورات",
        "See courses, who attended them, and their certificates.",
        "عرض الدورات والمشاركين فيها وشهاداتهم.",
    ),
    Capability(
        "training.manage",
        "training",
        "Manage training",
        "إدارة الدورات",
        "Add courses and employees, mark missed days and passes, and upload certificates.",
        "إضافة الدورات والموظفين وتسجيل أيام الغياب والاجتياز ورفع الشهادات.",
    ),
    Capability(
        "friday_duty.view",
        "friday_duty",
        "View issued Friday rosters",
        "عرض جداول دوام الجمعة الصادرة",
        "View and download issued Friday rosters for the whole site, including previous versions.",
        "عرض جداول دوام الجمعة الصادرة للموقع بأكمله وتنزيلها، بما فيها الإصدارات السابقة.",
        sensitive=False,
        requestable=True,
    ),
    Capability(
        "friday_duty.manage",
        "friday_duty",
        "Manage Friday duty",
        "إدارة دوام الجمعة",
        "Set the two office groups, review leave, and issue or revise site-wide Friday rosters.",
        "توزيع موظفي الدوام الرسمي على مجموعتين ومراجعة الإجازات وإصدار جداول دوام الجمعة للموقع وتعديلها.",
        sensitive=False,
        requestable=True,
    ),
    Capability(
        "timesheet.view",
        "timesheet",
        "View the time sheet",
        "عرض كشف الحضور",
        "See the monthly attendance grid and download the sheets.",
        "عرض شبكة الحضور الشهرية وتنزيل الكشوف.",
    ),
    Capability(
        "timesheet.edit",
        "timesheet",
        "Correct and close the time sheet",
        "تصحيح وإغلاق كشف الحضور",
        "Mark absence, correct cells, set the post count, and close or reopen a month.",
        "تسجيل الغياب وتصحيح الخلايا وضبط عدد النقاط وإغلاق الشهر أو إعادة فتحه.",
    ),
    Capability(
        "leaves.create",
        "leaves",
        "Create leaves",
        "تسجيل إجازات",
        "Record new leave requests.",
        "تسجيل طلبات إجازة جديدة.",
    ),
    Capability(
        "leaves.edit",
        "leaves",
        "Edit leaves",
        "تعديل الإجازات",
        "Amend leaves, attach certificates, and record duty returns.",
        "تعديل الإجازات وإرفاق الشهادات وتسجيل استئناف المناوبة.",
    ),
    Capability(
        "leaves.delete",
        "leaves",
        "Delete leaves",
        "حذف الإجازات",
        "Remove leave records.",
        "حذف سِجلات الإجازات.",
    ),
    Capability(
        "violations.view",
        "violations",
        "View violations",
        "عرض المخالفات",
        "See recorded violations.",
        "عرض المخالفات المسجَّلة.",
    ),
    Capability(
        "violations.create",
        "violations",
        "Create violations",
        "تسجيل مخالفات",
        "Record new violations.",
        "تسجيل مخالفات جديدة.",
    ),
    Capability(
        "violations.edit",
        "violations",
        "Edit violations",
        "تعديل المخالفات",
        "Correct violation details.",
        "تصحيح تفاصيل المخالفة.",
    ),
    Capability(
        "violations.delete",
        "violations",
        "Delete violations",
        "حذف المخالفات",
        "Remove violations.",
        "حذف المخالفات.",
    ),
    Capability(
        "documents.generate",
        "documents",
        "Generate documents",
        "إنشاء المستندات",
        "Create official documents from templates.",
        "إنشاء مستندات رسمية من القوالب.",
    ),
    Capability(
        "documents.duty_transfer",
        "documents",
        "Transfer duty locations",
        "نقل مواقع العمل",
        "Move employees between duty locations and issue the transfer letter.",
        "نقل الموظفين بين مواقع العمل وإصدار كتاب النقل.",
    ),
    Capability(
        "documents.scan",
        "documents",
        "Scan documents with OCR",
        "مسح المستندات بالتعرّف الضوئي",
        "Upload scans and run OCR to import documents.",
        "رفع المسحات وتشغيل التعرّف الضوئي على الحروف لاستيراد المستندات.",
    ),
    Capability(
        "books.view",
        "books",
        "View records",
        "عرض السجلات",
        "Open the Records page and browse the register.",
        "فتح صفحة المستندات وتصفّح السجل.",
    ),
    Capability(
        "books.ledger",
        "books_ledger",
        "Use Books Ledger",
        "استخدام المراسلات",
        "Send and receive internal correspondence. Without Records, only books the "
        "person wrote, received or was assigned can be opened.",
        "إرسال المراسلات الداخلية واستلامها. من دون «المستندات» لا يفتح الشخص إلا "
        "الكتب التي كتبها أو استلمها أو أُسندت إليه.",
    ),
    Capability(
        "books.ledger_team",
        "books_ledger",
        "See the department's shared correspondence",
        "الاطلاع على مراسلات القسم المشتركة",
        "See and work on correspondence shared with the person's department. A department's "
        "supervisors and managers have it from their position.",
        "الاطلاع على المراسلات المشتركة لقسم الشخص والعمل عليها. مشرفو القسم ومديروه "
        "يحصلون عليها بحكم مناصبهم.",
    ),
    Capability(
        "books.create",
        "books",
        "Create records",
        "إنشاء سجلات",
        "Start new records from forms or templates, and finish the General Books and "
        "Reports the person started.",
        "بدء سجلات جديدة من النماذج أو القوالب، وإكمال الكتب العامة والتقارير التي بدأها الشخص.",
    ),
    Capability(
        "books.edit",
        "books",
        "Edit records & attachments",
        "تعديل السجلات والمرفقات",
        "Edit fields, reviewers, attachments, and file scan-backs.",
        "تعديل الحقول والمراجعين والمرفقات وإيداع مسحات الكشف.",
    ),
    Capability(
        "books.author",
        "books",
        "Edit own papers",
        "تعديل الأوراق التي أنشأها الشخص",
        "Write in Word and correct only the General Books and Reports the person created. "
        "Their Reports carry their own name and signature.",
        "الكتابة في وورد وتصحيح الكتب العامة والتقارير التي أنشأها الشخص فقط. "
        "تحمل تقاريره اسمه وتوقيعه.",
    ),
    Capability(
        "books.submit",
        "books",
        "Submit for approval",
        "إرسال للاعتماد",
        "Send records into the approval chain.",
        "إرسال السجلات إلى مسار الاعتماد.",
    ),
    Capability(
        "books.approve",
        "books",
        "Approve / reject records",
        "اعتماد / رفض السجلات",
        "Approve, sign, or reject documents in the approval queue.",
        "اعتماد أو توقيع أو رفض المستندات في قائمة الانتظار.",
    ),
    Capability(
        "books.override_state",
        "books",
        "Force a record's state",
        "فرض حالة السجل",
        "Set any record to any state — draft, awaiting signature, awaiting scan, approved, returned, rejected, or voided — bypassing the approval chain. Admin-grade: it overrides who signed what.",
        "ضبط أي سجل على أي حالة — مسودة أو بانتظار توقيع أو بانتظار مسح أو معتمد أو مرتجع أو مرفوض أو ملغى — بتخطّي مسار الاعتماد. من رتبة المسؤول: يتجاوز من وقّع وماذا.",
    ),
    Capability(
        "books.templates",
        "books",
        "Manage Word templates",
        "إدارة قوالب وورد",
        "Edit the shared Word templates records are composed from.",
        "تعديل قوالب وورد المشتركة التي تُصاغ منها السجلات.",
    ),
    Capability(
        "books.delete",
        "books",
        "Delete records",
        "حذف السجلات",
        "Move records to the bin.",
        "نقل السجلات إلى المحذوفات.",
    ),
    Capability(
        "books.delete_voided",
        "books",
        "Delete voided records",
        "حذف السجلات الملغاة",
        "Move voided records to the bin.",
        "نقل السجلات الملغاة إلى المحذوفات.",
        sensitive=True,
        requestable=False,
    ),
    Capability(
        "books.routing_admin",
        "books",
        "Manage departments and routing",
        "إدارة الأقسام ومسارات المراسلات",
        "Manage departments, configure routing and resolve missing reviewers.",
        "إدارة الأقسام وضبط مسارات المراسلات ومعالجة غياب المراجع.",
        sensitive=True,
        requestable=False,
    ),
    Capability(
        "books.secret",
        "books",
        "Secret clearance",
        "تصريح الاطلاع على السري",
        "Open, create, and receive records marked Secret.",
        "فتح السجلات المصنّفة سرية وإنشاؤها واستلامها.",
        requestable=False,
    ),
    Capability(
        "permits.view",
        "permits",
        "View security permits",
        "عرض تصاريح الدخول",
        "See the security-zone entry-permit register and its status.",
        "عرض سجل تصاريح دخول المناطق الأمنية وحالتها.",
    ),
    Capability(
        "permits.create",
        "permits",
        "Issue permits",
        "إصدار التصاريح",
        "Register new security-zone entry permits.",
        "تسجيل تصاريح دخول جديدة للمناطق الأمنية.",
    ),
    Capability(
        "permits.edit",
        "permits",
        "Amend & renew permits",
        "تعديل التصاريح وتجديدها",
        "Edit people, vehicles, and documents; renew permits.",
        "تعديل الأشخاص والمركبات والمستندات وتجديد التصاريح.",
    ),
    Capability(
        "permits.revoke",
        "permits",
        "Revoke permits",
        "إلغاء التصاريح",
        "Revoke active entry permits.",
        "إلغاء التصاريح النشطة.",
    ),
    Capability(
        "permits.delete",
        "permits",
        "Delete permits",
        "حذف التصاريح",
        "Remove permit records.",
        "حذف سِجلات التصاريح.",
    ),
    Capability(
        "vehicles.view",
        "vehicles",
        "View vehicles",
        "عرض المركبات",
        "See the fleet hub, vehicle files, fines, accidents, maintenance, and reports.",
        "عرض مركز الأسطول وملفات المركبات والمخالفات والحوادث والصيانة والتقارير.",
    ),
    Capability(
        "vehicles.edit",
        "vehicles",
        "Manage vehicles",
        "إدارة المركبات",
        "Add and renew vehicles, manage sites, record fines, accidents, maintenance and photos, fetch fines from EVG, and generate vehicle letters.",
        "إضافة المركبات وتجديدها وإدارة المواقع وتسجيل المخالفات والحوادث والصيانة والصور وجلب المخالفات من بوابة المركبات وإنشاء خطابات المركبات.",
    ),
    Capability(
        "vehicles.delete",
        "vehicles",
        "Delete vehicle records",
        "حذف سجلات المركبات",
        "Delete fines, accidents, maintenance rows, and gallery photos.",
        "حذف المخالفات والحوادث وسجلات الصيانة وصور المعرض.",
    ),
    Capability(
        "store.view",
        "store",
        "View store",
        "عرض المخزن",
        "See Store items, deliveries, stock counts, disposals, and the Store dashboard.",
        "عرض أصناف المخزن والاستلامات والجرد الشهري والإتلاف ولوحة المخزن.",
    ),
    Capability(
        "store.edit",
        "store",
        "Manage store",
        "إدارة المخزن",
        "Add and archive Store items, log deliveries, record stock counts and disposals.",
        "إضافة أصناف المخزن وأرشفتها وتسجيل الاستلامات والجرد الشهري والإتلاف.",
    ),
    Capability(
        "uniform.view",
        "uniform",
        "View uniforms",
        "عرض الملابس",
        "View uniform stock, holdings, and history.",
        "عرض رصيد الملابس والعهد والسجل.",
    ),
    Capability(
        "uniform.edit",
        "uniform",
        "Manage uniforms",
        "إدارة الملابس",
        "Manage uniform items and stock transactions.",
        "إدارة أصناف الملابس وحركات المخزون.",
    ),
    Capability(
        "armory.view",
        "armory",
        "View armory",
        "عرض خزنة السلاح",
        "View armory safes, stock, signed papers and licences.",
        "عرض خزائن السلاح ومخزونها وأوراقها الموقعة والتراخيص.",
        sensitive=False,
        requestable=False,
    ),
    Capability(
        "armory.edit",
        "armory",
        "Manage armory",
        "إدارة خزنة السلاح",
        "Name safes and items, receive and hand out stock, and upload signed papers.",
        "تسمية الخزائن والأصناف، وإدخال المخزون وتسليمه، ورفع الأوراق الموقعة.",
        sensitive=False,
        requestable=False,
    ),
    Capability(
        "ledger.view",
        "ledger",
        "Open Email",
        "فتح البريد الإلكتروني",
        "Open the Email page and read messages.",
        "فتح صفحة البريد الإلكتروني وقراءة الرسائل.",
    ),
    Capability(
        "ledger.create",
        "ledger",
        "Create emails, contacts & recipient lists",
        "إنشاء الرسائل وجهات الاتصال وقوائم المستلمين",
        "Create email entries, contacts, and recipient lists.",
        "إنشاء قيود البريد وجهات الاتصال وقوائم المستلمين.",
    ),
    Capability(
        "ledger.edit",
        "ledger",
        "Edit emails & address book",
        "تعديل الرسائل وجهات الاتصال",
        "Edit email entries and lists, flag, star, and attach files.",
        "تعديل قيود البريد والقوائم والتمييز والإسناد النجمي وإرفاق الملفات.",
    ),
    Capability(
        "ledger.send",
        "ledger",
        "Hand off email to Outlook",
        "تسليم البريد إلى Outlook",
        "Hand off email to Outlook or push prepared drafts to your Outlook Drafts folder.",
        "سلّم البريد إلى Outlook أو ادفع المسودات الجاهزة إلى مجلد مسودات Outlook.",
    ),
    Capability(
        "ledger.delete",
        "ledger",
        "Delete emails, contacts & recipient lists",
        "حذف الرسائل وجهات الاتصال وقوائم المستلمين",
        "Remove email entries, contacts, and recipient lists.",
        "حذف قيود البريد وجهات الاتصال وقوائم المستلمين.",
    ),
    Capability(
        "email.manage",
        "email",
        "Manage your mailbox",
        "إدارة صندوق بريدك",
        "Link and sync your own mailbox.",
        "ربط صندوق بريدك ومزامنته.",
    ),
    Capability(
        "settings.view",
        "settings",
        "View settings",
        "عرض الإعدادات",
        "See application settings.",
        "عرض إعدادات التطبيق.",
    ),
    Capability(
        "settings.edit",
        "settings",
        "Change settings",
        "تغيير الإعدادات",
        "Change application settings.",
        "تغيير إعدادات التطبيق.",
    ),
    Capability(
        "submitters.manage",
        "submitters",
        "Manage submitters",
        "إدارة مقدّمي الطلبات",
        "Manage the list of document submitters.",
        "إدارة قائمة مقدّمي المستندات.",
    ),
    Capability(
        "editor_templates.manage",
        "editor_templates",
        "Manage editor templates",
        "إدارة قوالب المحرر",
        "Create and edit document editor templates.",
        "إنشاء وتعديل قوالب محرر المستندات.",
    ),
    Capability(
        "users.manage",
        "users",
        "Manage users + permissions",
        "إدارة المستخدمين + الصلاحيات",
        "Manage user accounts and their permissions (admin-only).",
        "إدارة حسابات المستخدمين وصلاحياتهم (للمسؤول فقط).",
        sensitive=True,
        requestable=False,
    ),
    Capability(
        "messages.broadcast",
        "messages",
        "Send group announcements",
        "إرسال إعلانات للمجموعات",
        "Post announcements (text or a document) to WhatsApp groups.",
        "نشر إعلانات نصية أو مستندات إلى مجموعات واتساب.",
    ),
    Capability(
        "messages.templates",
        "messages",
        "Manage message templates",
        "إدارة قوالب الرسائل",
        "Edit or reset employee message and email draft wording.",
        "تعديل صياغة رسائل الموظفين ومسودات البريد أو إعادتها إلى الافتراضي.",
    ),
    Capability(
        "feedback.manage",
        "feedback",
        "Manage app feedback",
        "إدارة ملاحظات التطبيق",
        "Read every Feedback submission in the Feedback inbox, reply, add owner notes, "
        "set statuses, link related submissions and record engineering brief links.",
        "قراءة جميع ملاحظات التطبيق في صندوق الملاحظات، والرد عليها، وتغيير حالاتها، "
        "وربط الملاحظات ذات الصلة، وإضافة مذكرات داخلية لا يراها مقدّم الملاحظة، "
        "وتسجيل روابط الموجزات الهندسية.",
        sensitive=True,
        requestable=False,
    ),
    Capability(
        "workforce.self.view",
        "workforce",
        "View own workforce record",
        "عرض سجلّك في القوى العاملة",
        "View your own schedule, attendance punches, and leave.",
        "عرض جدولك وبطاقات حضورك وإجازاتك الخاصة.",
    ),
    Capability(
        "workforce.dashboard.view",
        "workforce",
        "View workforce dashboard",
        "عرض لوحة القوى العاملة",
        "View aggregate workforce dashboard data inside assigned scope.",
        "عرض بيانات لوحة القوى العاملة الإجمالية ضمن النطاق المسند إليك.",
    ),
    Capability(
        "workforce.people.view",
        "workforce",
        "View workforce people",
        "عرض منتسبي القوى العاملة",
        "View roster and attendance details inside assigned scope.",
        "عرض الكشف وتفاصيل الحضور ضمن النطاق المسند.",
    ),
    Capability(
        "workforce.schedule.manage",
        "workforce",
        "Manage workforce schedules",
        "إدارة الجداول",
        "Manage crews, rotations, memberships, and schedule overrides.",
        "إدارة الفرق والدورة والعضويات وتجاوزات الجدول.",
    ),
    Capability(
        "workforce.duty_cover.manage",
        "workforce",
        "Manage temporary duty cover",
        "إدارة التكليف المؤقت بالعمل",
        "Create, extend, return or cancel temporary cover for employees within home scope.",
        "بدء التكليف المؤقت للموظفين داخل نطاق موقعهم الأصلي أو تمديده أو إنهاؤه أو إلغاؤه.",
        sensitive=False,
        requestable=True,
    ),
    Capability(
        "workforce.policy.manage",
        "workforce",
        "Manage workforce policies",
        "إدارة السياسات",
        "Manage staffing requirements, attendance policies, and excusing leave kinds.",
        "إدارة متطلبات التوظيف وسياسات الحضور وأنواع الإجازات المستثناة.",
    ),
    Capability(
        "workforce.attendance.review",
        "workforce",
        "Review workforce attendance",
        "مراجعة الحضور",
        "Review workforce attendance cases, exceptions, and source facts.",
        "مراجعة حالات الحضور والاستثناءات والبيانات المصدرية.",
    ),
    Capability(
        "workforce.attendance.correct",
        "workforce",
        "Correct workforce attendance",
        "تصحيح الحضور",
        "Create audited workforce attendance adjustments.",
        "إنشاء تعديلات حضور مُدقَّقة ومسجَّلة.",
    ),
    Capability(
        "workforce.integration.manage",
        "workforce",
        "Manage workforce integration",
        "إدارة تكامل القوى العاملة",
        "Manage workforce provider status, mappings, tests, and synchronization.",
        "إدارة حالة مزوّد القوى العاملة والربط واختبارات المزامنة.",
    ),
    Capability(
        "portal.manage",
        "portal",
        "Answer employee requests",
        "الرد على طلبات الموظفين",
        "See and answer what employees send from their own page, and send them its link.",
        "الاطلاع على ما يرسله الموظفون من صفحتهم والرد عليه، وإرسال رابط الصفحة إليهم.",
        sensitive=True,
        requestable=False,
    ),
    Capability(
        "system.admin",
        "system",
        "Admin key + v3 migration",
        "مفتاح المسؤول + ترحيل الإصدار الثالث",
        "Use the admin key and run system/migration tools (admin-only).",
        "استخدام مفتاح المسؤول وتشغيل أدوات النظام والترحيل (للمسؤول فقط).",
        sensitive=True,
        requestable=False,
    ),
)

CAPABILITY_IDS: Final[frozenset[str]] = frozenset(c.id for c in CAPABILITIES)
SENSITIVE_CAPABILITY_IDS: Final[frozenset[str]] = frozenset(
    c.id for c in CAPABILITIES if c.sensitive
)

# Convenience: the complete set (what the admin preset resolves to).
ALL_CAPABILITIES: Final[frozenset[str]] = CAPABILITY_IDS


# ─── Role presets ───────────────────────────────────────────────────────────────
# Operator: read-only across the app + the daily-work write surfaces (document
# generation, ledger entries, and Outlook handoff, including entry deletion —
# ledger.delete was held pre-split and is preserved).
# Manager: adds the management writes. Admin: everything.
_OPERATOR_CAPS: Final[frozenset[str]] = frozenset(
    {
        "app.access",
        "employees.view",
        "expiry.view",
        "leaves.view",
        "training.view",
        "timesheet.view",
        "violations.view",
        "documents.generate",
        "documents.duty_transfer",
        "documents.scan",
        "books.view",
        "books.ledger",
        "books.ledger_team",
        "permits.view",
        "ledger.view",
        "ledger.create",
        "ledger.edit",
        "ledger.send",
        "ledger.delete",
        "email.manage",
        "settings.view",
        "workforce.self.view",
    }
)

# Atomic equivalents of the old bundled manager grants, plus the newer
# per-domain grants upstream presets carry (timesheet). Workforce is
# intentionally absent: it always needs an explicit grant + scope.
_MANAGER_EXTRA: Final[frozenset[str]] = frozenset(
    {
        "inmate_statistics.review",
        "inmate_statistics.approve",
        "employees.create",
        "employees.edit",
        "employees.vault.manage",
        "employees.notify",
        "leaves.create",
        "leaves.edit",
        "leaves.delete",
        "training.manage",
        "violations.create",
        "violations.edit",
        "violations.delete",
        "books.create",
        "books.edit",
        "books.submit",
        "books.templates",
        "books.delete",
        "books.approve",
        "permits.create",
        "permits.edit",
        "permits.revoke",
        "permits.delete",
        "ledger.delete",
        "submitters.manage",
        "editor_templates.manage",
        "timesheet.edit",
        "store.view",
        "uniform.view",
    }
)

_MANAGER_CAPS: Final[frozenset[str]] = (_OPERATOR_CAPS | _MANAGER_EXTRA) - frozenset(
    {"workforce.self.view"}
)

# Inmate reporter may write two narrowly-scoped services via their own forms.
# No generic books.create/books.edit capability is granted.
INMATE_REPORTER_CAPS: Final[frozenset[str]] = frozenset(
    {
        "app.access",
        "documents.generate",
        "books.view",
        "books.submit",
        f"{SERVICE_CAP_PREFIX}Inmate Conduct Violations",
        f"{SERVICE_RECORDS_CAP_PREFIX}Inmate Conduct Violations",
        f"{CATEGORY_CAP_PREFIX}13/1",
        f"{SERVICE_CAP_PREFIX}Report",
        f"{SERVICE_RECORDS_CAP_PREFIX}Report",
    }
)
# Fleet reporter: runs the fleet hub (no deletions) and authors Reports and the
# vehicle papers. Its General Books are the vehicle services' (the maintenance
# request, 11/1); it starts none of its own (documents/generate and Word refuse
# SCOPED_ROLE_SERVICE_FORBIDDEN) and only revises its returned ones. Like the
# inmate role it holds no generic books.create/books.edit; its own-paper
# authoring is a scoped runtime rule (book_service.require_fleet_write_access).
_FLEET_REPORTER_SERVICES: Final[tuple[str, ...]] = (
    "General Book",
    "Report",
    "Vehicle Fines",
    "Vehicle Accident Report",
    # Generating the mileage log is a vehicles.edit action (odometer form).
    "Vehicle Mileage Log",
)
FLEET_REPORTER_CAPS: Final[frozenset[str]] = frozenset(
    {
        "app.access",
        "documents.generate",
        "books.view",
        "books.submit",
        "vehicles.view",
        "vehicles.edit",
        f"{CATEGORY_CAP_PREFIX}7/1",
        f"{CATEGORY_CAP_PREFIX}11/1",
        f"{WRITE_CATEGORY_CAP_PREFIX}7/1",
        f"{WRITE_CATEGORY_CAP_PREFIX}11/1",
        *(f"{SERVICE_CAP_PREFIX}{service}" for service in _FLEET_REPORTER_SERVICES),
        *(f"{SERVICE_RECORDS_CAP_PREFIX}{service}" for service in _FLEET_REPORTER_SERVICES),
    }
)
# Correspondent: Books Ledger, General Book and Report. No Records page, no Email,
# and ``books.author`` instead of ``books.edit``, which could also file or replace
# a signed copy on the person's own paper.
CORRESPONDENT_CAPS: Final[frozenset[str]] = frozenset(
    {
        "app.access",
        "documents.generate",
        "books.ledger",
        "books.create",
        "books.author",
        "books.submit",
    }
)
#: What a role receives of the dynamic families in place of the general automatic
#: set. A starting point, not a ceiling: an administrator can grant more to a person.
ROLE_DYNAMIC_DEFAULTS: Final[dict[str, frozenset[str]]] = {
    CORRESPONDENT_ROLE: frozenset(
        {
            f"{SERVICE_CAP_PREFIX}General Book",
            f"{SERVICE_CAP_PREFIX}Report",
            f"{WRITE_CATEGORY_CAP_PREFIX}12/1",
            f"{WRITE_CATEGORY_CAP_PREFIX}13/1",
            f"{WRITE_CATEGORY_CAP_PREFIX}15/1",
            # Reading is already held to papers they wrote, received or review.
            *AUTO_GRANTED_SERVICE_RECORDS_CAPABILITY_IDS,
            *CLASSIFICATION_CATEGORY_CAPABILITY_IDS,
        }
    ),
}
ROLE_DEFAULTS: Final[dict[str, frozenset[str]]] = {
    OPERATOR_ROLE: _OPERATOR_CAPS,
    MANAGER_ROLE: _MANAGER_CAPS,
    ADMIN_ROLE: ALL_CAPABILITIES,
    INMATE_REPORTER_ROLE: INMATE_REPORTER_CAPS,
    FLEET_REPORTER_ROLE: FLEET_REPORTER_CAPS,
    CORRESPONDENT_ROLE: CORRESPONDENT_CAPS,
}


def default_caps_for_role(role: str) -> frozenset[str]:
    """Role-preset capability bundle. Unknown roles get the operator default."""
    return ROLE_DEFAULTS.get(role, _OPERATOR_CAPS)


__all__ = [
    "ALL_CAPABILITIES",
    "AUTO_GRANTED_SERVICE_CAPABILITY_IDS",
    "AUTO_GRANTED_SERVICE_RECORDS_CAPABILITY_IDS",
    "CAPABILITIES",
    "CAPABILITY_IDS",
    "CATEGORY_CAP_PREFIX",
    "CLASSIFICATION_CATEGORY_CAPABILITY_IDS",
    "CORRESPONDENT_CAPS",
    "FLEET_REPORTER_CAPS",
    "INMATE_REPORTER_CAPS",
    "OPT_IN_SERVICE_IDS",
    "PAPER_ACCESS_CAPS",
    "ROLE_DEFAULTS",
    "ROLE_DYNAMIC_DEFAULTS",
    "SENSITIVE_CAPABILITY_IDS",
    "SERVICE_CAPABILITY_IDS",
    "SERVICE_CAP_PREFIX",
    "SERVICE_RECORDS_CAPABILITY_IDS",
    "SERVICE_RECORDS_CAP_PREFIX",
    "WRITE_CATEGORY_CAPABILITY_IDS",
    "WRITE_CATEGORY_CAP_PREFIX",
    "Capability",
    "default_caps_for_role",
]
