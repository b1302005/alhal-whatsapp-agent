# مشروع: موظف واتساب «الحل السريع لخدمات التنظيف» (أبوظبي)

الرد على المستخدم: عربي خليجي، مختصر. اقرأ هذا الملف بدل ما تعيد الاستكشاف.

## الهدف
Agent واتساب يرد على الزبائن 24/7، ويسجل الحجوزات في شيت مخصص للبوت (مو شيت AppSheet الرئيسي)، ويحوّل لموظف.
لاحقاً: نمط داخلي (رقم المالك + رقم Andien) لقراءة بيانات العمال والدفعات والعقود، وتذكير الزبائن بعد أسبوع (قوالب Meta)، وإرسال الحجز للسواقين.
قواعد: الزبون ما يشوف بيانات العمال أو المالية أبداً. الكتابة في الـ Sheet عبر أدوات محددة، append بس، بدون حذف أبداً.

## Kapso (مشروع "Quick Solution Cleaning Services" `c0958c7e-aae8-4fef-ac6d-95cadecddd25`)
- MCP: `https://api.kapso.ai/mcp`، مسجل في سكربت البيئة. المفتاح network secret على البيئة (الـ proxy يحقنه).
- الأرقام:
  - إنتاج: `+1 555-950-3401` «Quick Solution Cleaning Service»، phone_number_id `1613571115167110` (رقم أمريكي من Kapso، مو رقم الشركة الإماراتي).
  - Sandbox: `597907523413541` (+56920403095). جلسة التستر لرقم المالك تنتهي، وتتجدد بـ create_whatsapp_sandbox_session.
- Workflow «موظف الواتساب - الحل السريع» id `bd95a63e-4abf-4a27-bb57-3318a1465c1e`: start → agent (claude-sonnet-5-5 `1caa3ea4-…`، temp 0.3، reasoning high، debounce 4s). Triggers inbound_message على الرقمين (Sandbox `3a2a37f4-…`، إنتاج `46fa1945-…`).
- الـ system_prompt = `preamble.md` + `prompt.md` (بدون أول سطر). اللي منشور الحين lock 32. **المالك يعدل البرومبت أحياناً من لوحة Kapso**: قبل أي تعديل اسحب الـ prompt الحي بـ get_workflow_definition وقارنه بـ prompt.md.
- Function `save-booking` id `d4cef160-7891-49c2-aebc-9272396f2f4d` (deployed). فيه أداتين بنفس الـ function_id (الـ slug بروحه ما يربط): `save_booking`، و`lookup_customer` (input `{action:"lookup_customer"}`).
- طريقة النشر: ابني الـ JSON بـ python وارسله بـ curl لـ MCP (`X-API-Key: proxy-injected`) بدل ما تلصق البرومبت في tool call.
- السر `GOOGLE_SA_JSON`: انطلب بـ request_secret (connect session `01a28dc7-0019-71a3-a32c-89d92927afbe`). بعد ما يحطه المالك: get_connect_session، بعدين set_function_secret(id=function، name=GOOGLE_SA_JSON، secret=GOOGLE_SA_JSON).

## Google Sheet (شيت البوت بس)
- «Quick Solution - WhatsApp Bot Data» id `1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc`. **لا تلمس الشيت الرئيسي `1QYnAhRY…` ولا تطلب مشاركته.**
- `Customers` (قراءة، نسخة متزامنة): CustomerID, FullName, Phone, WhatsApp, Address, HouseNumber, LocationLink, Status, PreferredWorker. الأرقام 9715xxxxxxxx.
  - lookup_customer يدور برقم المرسل من سياق الواتساب بس (مو من الموديل). يرجع الاسم والعنوان والبيت واللوكيشن بس، بدون PreferredWorker وبدون ID.
- `Prices` (قراءة): **المصدر الوحيد للأسعار.** الـ function يقراه في كل استدعاء: HourlyRate (35 MBZ، 45 الباقي، 45 نفس اليوم من 16:00 في كل المناطق حتى MBZ)، وCutOff 19:30، وDeliveryFee 30 + DeliveryThreshold 120، وToolsFee 50، وDiscounts «Owner only». StandardHours للمرجع بس.
  - التوصيل: إذا سعر × ساعات × عاملات (بدون الأدوات) < DeliveryThreshold، ينضاف DeliveryFee مرة وحدة. **قانون الـ 120 سري:** الزبون يشوف «توصيل 30» بس.
  - الخصم: البوت ما يعطي ولا يوعد. يقول «بنشيك مع المدير ونرد عليك»، ويكمل الحجز، ويرسل wants_discount=true (ينكتب «يطلب خصم» في Notes)، وبعدها handoff. المالك يقرر (40 أو 35 للمناطق القريبة مثل بني ياس).
  - lookup_customer يرجع `prices` (صفوف التاب كما هي) للموديل. save_booking يرفض أي hourly_price مو موجود في HourlyRate، والساعات من 1 لين 12. المجموع = أجر العاملات + DeliveryFee (إذا الأجر < DeliveryThreshold) + ToolsFee.
  - إذا التاب ناقص، الـ function يرجع خطأ وما يكتب شي، والبوت يحوّل للمسؤول.
  - البرومبت ما فيه ولا رقم سعر (الأمثلة فيها {سعر المنطقة}). البرومبت يذكر أسماء الأسطر (HourlyRate بمناطقها، DeliveryThreshold، DeliveryFee، ToolsFee، CutOff). إذا المالك غيّر اسم سطر، عدّل الكود والبرومبت.
- `BotBookings` (append بس، RAW): BotBookingID, CreatedAt (DD/MM/YYYY HH:mm دبي), CustomerPhone, CustomerName, CustomerID, Area, HouseNumber, LocationLink, BookingDate DD/MM/YYYY, BookingTime «9:00 am», Hours, Tools Yes/No, HourlyPrice, TotalAmount, Status=New, Notes (عدد العاملات + التوصيل + العنوان + الملاحظات).
- الوصول: Service Account `whatsapp-bot@quicksolution-whatsapp-bot.iam.gserviceaccount.com`، مشارك مع هذا الشيت بس (Editor). السر مربوط بالـ function (19/12).
- الاسم: البوت ما يسأل عنه؛ الـ function ياخذه من Customers، أو من الموديل، أو من اسم الواتساب (whatsapp_context.conversation.contact_name). الزبون ما ينعطى رقم الطلب.
- تجربة 19/12: lookup (موجود وغير موجود) نجح، وsave كتب صف تجربة `WA-MXUAH2JX` (TEST، المالك يحذفه).

## الملفات
- `preamble.md` + `prompt.md`: البرومبت (مطابق للحي في Kapso).
- `functions/sheets-booking.js`: كود save_booking + lookup_customer. الأسعار والرسوم من تبويب Prices، والساعات من 1 لين 12.
- `functions/sheets-booking.test.mjs`: `node functions/sheets-booking.test.mjs` (ينجح).

## الأسعار (من المالك، التفاصيل في prompt.md)
مدينة محمد بن زايد 35، والباقي 45. طلبات نفس اليوم من 16:00 = 45 في كل المناطق، وبعد 19:30 تحويل. التوصيل 30 إذا أجر العاملات أقل من 120 (سري)، والأدوات +50 (ما تدخل في الـ 120). كل الأرقام من تبويب Prices. الفصال: «بنشيك مع المدير» + «يطلب خصم» في Notes. زبون واحد في MBZ حوض 17 سعره خاص، فيتحول.

## ننتظر من المالك
سعر زبون حوض 17، خصم الـ 3 أيام، برا أبوظبي، الدفع والإلغاء، وهل يربط رقم الشركة الإماراتي (coexistence) بدل الرقم الأمريكي.

## الخطوة الجاية
1. تجربة واتساب حقيقية نجحت 19/12 (WA-MXUARFQK). بعد تعديل الاسم ورقم الطلب: تجربة ثانية من رقم جديد.
