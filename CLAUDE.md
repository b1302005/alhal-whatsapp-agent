# مشروع: موظف واتساب «الحل السريع لخدمات التنظيف» (أبوظبي)

الرد على المستخدم: عربي خليجي، مختصر. اقرأ هذا الملف بدل ما تعيد الاستكشاف.

## الهدف
Agent واتساب يرد على الزبائن 24/7، ويسجل الحجوزات في Google Sheet (عليه AppSheet)، ويحوّل لموظف.
لاحقاً: نمط داخلي (رقم المالك + رقم Andien) لقراءة بيانات العمال والدفعات والعقود، وتذكير الزبائن بعد أسبوع (قوالب Meta)، وإرسال الحجز للسواقين.
قواعد: الزبون ما يشوف بيانات العمال أو المالية أبداً. الكتابة في الـ Sheet عبر أدوات محددة، بدون حذف أبداً.
المرحلة 1 (الحين): رد + تسجيل حجز + تحويل. التجربة على Kapso فقط، بدون Claude Agent SDK.

## Kapso
- MCP: `https://api.kapso.ai/mcp` (مسجل بـ `claude mcp add --transport http --scope user kapso ... --header "X-API-Key: proxy-injected"`). المفتاح محفوظ كـ network secret على البيئة، والـ proxy يحقنه.
- المشروع: "Default project" `c0958c7e-aae8-4fef-ac6d-95cadecddd25`. ما فيه رقم خاص بعد.
- Sandbox: `phone_number_id=597907523413541` (+56920403095)، ورقم المالك (+971…10) مفعّل كـ tester.
- الموديل المقترح للـ agent node: `claude-sonnet-5-5` → provider_model_id `1caa3ea4-b319-462b-abae-025bcfdd8cf1`.
- شكل function tool في agent config: `flow_agent_function_tools: [{name, description, function_slug, input_schema}]`. الـ function تاخذ `body.input` + `execution_context.context.phone_number`.
- Skills مركبة: automate-whatsapp, integrate-whatsapp, observe-whatsapp (في `/home/user/.claude/skills/`).
- Workflow منشور: «موظف الواتساب - الحل السريع» id `bd95a63e-4abf-4a27-bb57-3318a1465c1e` (slug `alhal-customer-agent`): start → agent (sonnet-5-5، temp 0.3، debounce 4s). Trigger inbound_message على الـ Sandbox id `3a2a37f4-53ce-446d-8d17-e27b615f95b6`.
- الـ system_prompt = مقدمة «تعليمات التشغيل» (مرحلة تجريبية، [ ] = غير محسوم → تحويل) + `prompt.md`. لتحديثه: عدّل prompt.md وأعد بناء الـ config بنفس الطريقة ثم update_workflow + publish_workflow.
- ما فيه function في Kapso للحين.

## Google Sheet
- «الحل السريع لخدمات التنظيف» id `1QYnAhRYsJxpzAboldls2vwTOMsRhUcGxfYLfdJPyjXE` (مرجّح إنه حق AppSheet، ما تأكدنا).
- تقريباً كله عناوين بس. `Workers` فيه 22 عامل. `Bookings` فاضي، أعمدته A..Y:
  CustomerName, DriverInstructions, CustomerLocation, CustomerPhone, CustomerAddress, HouseNumber, Workers_Names, CleaningMaterials, BookingDate, BookingTime, ServiceType, WorkersCount, Hours, Discount, HourlyPrice, TotalAmount, PaymentStatus, BookingStatus, SupervisorID, Notes, MaterialsPrice, BookingID, CustomerID, ShiftType, ContractID
- قرارات المالك: تاب جديد `AvailableSlots` (SlotDate, SlotTime, AvailableWorkers) **ما انعمل بعد**. الوصول عبر Service Account (Editor) **المالك ما سواه بعد**، والمفتاح يتحط كـ secret `GOOGLE_SA_JSON` في Kapso من الداشبورد (لا يتلصق في الشات).

## الملفات
- `prompt.md`: البرومبت (المالك يعدله). فيه [ ] ناقصة.
- `functions/sheets-booking.js`: function للـ Kapso (list_slots / book، append بس). **ينتظر تحديث**: الأسعار تغيرت (35 MBZ / 45 الباقي / +30 توصيل تحت 4 ساعات).
- `functions/sheets-booking.test.mjs`: اختبار بـ mock. **ما انشغل بعد**: `node functions/sheets-booking.test.mjs`

## الأسعار (من المالك)
- مدينة محمد بن زايد 35 درهم للساعة، وباقي أبوظبي 45. أقل حجز 4 ساعات للعاملة. أقل من 4 ساعات: +30 درهم توصيل.
- زبائن «مط45/مط40/مط35» (اسمهم في جوال المالك) = سعر ثابت. يحتاج قائمة أرقام.
- أكثر من 3 أيام في الأسبوع: 45 ← 35 (لبعض الزبائن).
- الفصال ← تحويل للمالك.
- الشغل 7 الصبح لين 12 بالليل. الأفضل الحجز قبل بيوم. آخر حجز لنفس اليوم 6 المساء. المستعجل: نعرض باچر، وإذا رفض ← تحويل.

## ننتظر من المالك
قائمة أرقام «مط» وأسعارها، أقل ساعات تحت 4، هل الـ 30 للحجز ولا للعاملة، خصم الـ 3 أيام (تلقائي ولا تحويل)، سعر المواد، آخر وقت بداية، لمن التحويل (رقم)، برا أبوظبي، الدفع والإلغاء.

## الخطوة الجاية
1. ✅ البرومبت على Kapso. المالك يجرب من جواله ويعطي ملاحظات.
2. بعدها: Service Account + AvailableSlots + deploy للـ function وربطها كأدوات.
