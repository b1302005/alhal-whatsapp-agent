# مشروع: موظف واتساب «الحل السريع لخدمات التنظيف» (أبوظبي)

الرد على المستخدم: عربي خليجي، مختصر. اقرأ هذا الملف بدل ما تعيد الاستكشاف.

## الهدف
Agent واتساب يرد على الزبائن 24/7، ويسجل الحجوزات في Google Sheet (عليه AppSheet)، ويحوّل لموظف.
لاحقاً: نمط داخلي (رقم المالك + رقم Andien) لقراءة بيانات العمال والدفعات والعقود، وتذكير الزبائن بعد أسبوع (قوالب Meta)، وإرسال الحجز للسواقين.
قواعد: الزبون ما يشوف بيانات العمال أو المالية أبداً. الكتابة في الـ Sheet عبر أدوات محددة، append بس، بدون حذف أبداً.

## Kapso (مشروع "Quick Solution Cleaning Services" `c0958c7e-aae8-4fef-ac6d-95cadecddd25`)
- MCP: `https://api.kapso.ai/mcp`، مسجل في سكربت البيئة. المفتاح network secret على البيئة (الـ proxy يحقنه).
- الأرقام:
  - إنتاج: `+1 555-950-3401` «Quick Solution Cleaning Service»، phone_number_id `1613571115167110` (رقم أمريكي من Kapso، مو رقم الشركة الإماراتي).
  - Sandbox: `597907523413541` (+56920403095). جلسة التستر لرقم المالك تنتهي، وتتجدد بـ create_whatsapp_sandbox_session.
- Workflow «موظف الواتساب - الحل السريع» id `bd95a63e-4abf-4a27-bb57-3318a1465c1e`: start → agent (claude-sonnet-5-5 `1caa3ea4-…`، temp 0.3، reasoning high، debounce 4s). Triggers inbound_message على الرقمين (Sandbox `3a2a37f4-…`، إنتاج `46fa1945-…`).
- الـ system_prompt = مقدمة «تعليمات التشغيل» (كيف يستدعي save_booking) + `prompt.md`. **المالك يعدل البرومبت أحياناً من لوحة Kapso**: قبل أي تعديل اسحب الـ prompt الحي بـ get_workflow_definition وقارنه بـ prompt.md.
- Function `save-booking` id `d4cef160-7891-49c2-aebc-9272396f2f4d` (deployed). مربوط كـ function tool `save_booking` بـ `function_id` (الـ slug بروحه ما يربط).
- السر `GOOGLE_SA_JSON`: انطلب بـ request_secret (connect session `01a28dc7-0019-71a3-a32c-89d92927afbe`). بعد ما يحطه المالك: get_connect_session، بعدين set_function_secret(id=function، name=GOOGLE_SA_JSON، secret=GOOGLE_SA_JSON).

## Google Sheet
- «الحل السريع لخدمات التنظيف» id `1QYnAhRYsJxpzAboldls2vwTOMsRhUcGxfYLfdJPyjXE` (مرجّح إنه حق AppSheet).
- `Bookings` أعمدته: CustomerName, DriverInstructions, CustomerLocation, CustomerPhone, CustomerAddress, HouseNumber, Workers_Names, CleaningMaterials, BookingDate, BookingTime, ServiceType, WorkersCount, Hours, Discount, HourlyPrice, TotalAmount, PaymentStatus, BookingStatus, SupervisorID, Notes, MaterialsPrice, BookingID, CustomerID, ShiftType, ContractID
- ما فيه `AvailableSlots`: قاعدة المالك «دايماً متوفرين»، والفريق يأكد. الـ function يضيف صف Pending بس.
- الوصول: Service Account بصلاحية Editor على الـ Sheet. **المالك ما سواه للحين.**

## الملفات
- `prompt.md`: البرومبت (نسخة مطابقة للحي في Kapso).
- `functions/sheets-booking.js`: كود save-booking. السعر 35/45، +30 تحت 4 ساعات، +50 أدوات، 2–12 ساعة.
- `functions/sheets-booking.test.mjs`: `node functions/sheets-booking.test.mjs` (ينجح).

## الأسعار (من المالك، التفاصيل في prompt.md)
مدينة محمد بن زايد 35، والباقي 45. طلبات نفس اليوم من 5:30 لين 7:30 = 45، وبعد 7:30 تحويل. أقل من 4 ساعات +30، والأدوات +50. الفصال تحويل. زبون واحد في MBZ حوض 17 سعره خاص، فيتحول.

## ننتظر من المالك
Service Account + السر، سعر زبون حوض 17، أقل ساعات تحت 4، خصم الـ 3 أيام، برا أبوظبي، الدفع والإلغاء، وهل يربط رقم الشركة الإماراتي (coexistence) بدل الرقم الأمريكي.

## الخطوة الجاية
1. المالك يسوي Service Account ويحط السر، بعدها set_function_secret ونجرب حجز كامل على الـ Sandbox ونشيك الصف في Bookings.
