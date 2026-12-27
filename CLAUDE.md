# مشروع: موظف واتساب «الحل السريع لخدمات التنظيف» (أبوظبي)

الرد على المستخدم: عربي خليجي، مختصر. اقرأ هذا الملف بدل ما تعيد الاستكشاف.

## الهدف (المواصفات النهائية من المالك 19/12، تلغي اللي قبلها)
Agent واتساب يرد 24/7 بلغة الزبون، يعطي الأسعار، **ويأكد الحجز بنفسه** (يختار عاملة فاضية)، ويسجل الإيصالات والتعديل والإلغاء، ويرسل للسواق، وينبه المالك.
قواعد: يقرأ بس Customers, Prices, Workers, Leave, Schedule, Availability, Settings. يكتب بس في BotBookings (append + تحديث أعمدة محددة في صفوف المرسل نفسه)، وما يحذف شي أبداً. ما يراسل العاملات أبداً. رقم الطلب ما ينعرض للزبون. أي سؤال مب عن الحجز أو الأسعار: «تواصل معنا على الرقم 0508197010». مفتاح الـ Service Account ما ينحط في الكود ولا في GitHub، بس في Secrets.

## Kapso (مشروع "Quick Solution Cleaning Services" `c0958c7e-aae8-4fef-ac6d-95cadecddd25`)
- MCP: `https://api.kapso.ai/mcp`، مسجل في سكربت البيئة. المفتاح network secret على البيئة (الـ proxy يحقنه لـ api.kapso.ai، يعني curl بـ `X-API-Key: proxy-injected` يشتغل للـ MCP وللـ REST).
- الأرقام:
  - إنتاج: `+1 555-950-3401`، phone_number_id `1613571115167110` (رقم أمريكي من Kapso). الرسائل للسواق والمالك تطلع منه (ثابت في الكود BOT_PHONE_ID).
  - Sandbox: `597907523413541` (+56920403095).
- Workflow id `bd95a63e-4abf-4a27-bb57-3318a1465c1e`: start → agent (claude-sonnet-5-5 `1caa3ea4-…`، temp 0.3، reasoning high، debounce 4s). Triggers inbound_message على الرقمين.
- الـ system_prompt = `preamble.md` + `prompt.md` (بدون أول سطر). المنشور الحين **lock 45**. **المالك يعدل البرومبت أحياناً من لوحة Kapso**: قبل أي تعديل اسحب الحي بـ get_workflow_definition(id) وقارنه.
- Function `save-booking` id `d4cef160-7891-49c2-aebc-9272396f2f4d`. ست أدوات بنفس الـ function_id (في flow_agent_function_tools): `lookup_customer`, `check_availability`, `save_booking` (بدون action)، `record_receipt`, `update_booking`, `notify_owner` (كلها input.action). وفي `driver_digest` للمجدول بس (يرفض إذا فيه رقم مرسل).
- Invoke URL (للمجدول): `POST https://api.kapso.ai/platform/v1/functions/<id>/invoke` بـ X-API-Key، الـ body `{input:{action:"driver_digest"}}`. جربته 19/12 ويشتغل.
- طريقة النشر: python يبني JSON في scratchpad، curl لـ MCP. الترتيب: update_function → deploy_function → get_function لين deployed → update_workflow (lock الحي) → publish_workflow.
- Secrets على الـ function: `GOOGLE_SA_JSON` و`KAPSO_API_KEY` (الاثنين مربوطين من Secrets المشروع؛ KAPSO_API_KEY مفتاح جديد اسمه bot-function، ربطته 19/12).

## Google Sheet (شيت البوت بس)
- «Quick Solution - WhatsApp Bot Data» id `1YLiCNiF7hwv8Vf-f35NsTdupnTQx_4bRUdmy65rojSc`. **لا تلمس الشيت الرئيسي `1QYnAhRY…` ولا تطلب مشاركته.** Service Account `whatsapp-bot@quicksolution-whatsapp-bot.iam.gserviceaccount.com` (Editor على هذا بس).
- الـ function يقرا كل التبويبات بطلب واحد (values:batchGet).
- `Customers`: CustomerID, FullName, Phone, WhatsApp, Address, HouseNumber, LocationLink, Status, PreferredWorker, BotNote. البحث برقم المرسل من سياق الواتساب بس. lookup يرجع الاسم والعنوان والبيت واللوكيشن وbot_note، بدون ID وبدون PreferredWorker. PreferredWorker يُستخدم داخلياً كأول اختيار للعاملة. سكربت المالك في الشيت الرئيسي يضيف الزبون الجديد كل 5 دقايق؛ البوت ما يكتب في Customers.
- `Prices` (المصدر الوحيد للأسعار): HourlyRate «Mohamed Bin Zayed City» 35، «Other Abu Dhabi areas» 45، «Same-day requests from 16:00 …» 45؛ CutOff «Same-day after 19:30»؛ StandardHours 4؛ ToolsFee 50؛ DeliveryFee 30؛ Discounts value «Bani Yas / Shakhbout: min 40; Khalifa City: min 35» (الكود يحلل هالنص).
  - الكود يعتمد على: سطر HourlyRate فيه «other»، وسطر فيه «same-day» ووقت HH:MM، وCutOff فيه HH:MM، وصيغة Discounts «أسماء / أسماء: min N; …». إذا تغيرت، عدّل الكود. إذا ناقص: internal_error بدون كتابة.
  - save_booking ياخذ price_area (اسم سطر HourlyRate أو اسم من Discounts) وhourly_price، ويتحقق: نفس اليوم بعد 16:00 = سعر Same-day بالضبط؛ غير كذا بين الحد الأدنى (Discounts) وسعر المنطقة؛ أو رقم مكتوب في BotNote (سعر خاص). بعد CutOff لنفس اليوم: after_cutoff.
  - المجموع = سعر × ساعات × عاملات + DeliveryFee (إذا ساعات × عاملات < StandardHours) + ToolsFee. Notes: «توصيل 30»، «خصم» أو «سعر خاص»، العنوان، ملاحظات.
- `Settings` (Key, Value): TestWhatsApp 971521788025 (نهيان للتجربة؛ المالك اعتمد البوت 19/12 وشلت رقمه: Status=Test، رسالة السواق تروح للمالك بس، ما تحجز عاملة، تنبيه المالك يبدأ بـ TEST.)، DriverWhatsApp 971509143452، OwnerWhatsApp 971508197010، SupervisorWhatsApp، DriverDayBeforeTime 21:00، Bank* (أضفتها 19/12: BankMaryahName/AccountName/IBAN، BankADIBName/Account، ترجع للموديل كـ payment_accounts)، FirstBookingTime 08:00 / LastBookingTime 20:00 (للاقتراحات بس).
- `Workers` (WorkerID, ShortName)، `Availability` (Available FALSE + Until فاضي = مب متوفرة؛ Until = مب متوفرة لين هالوقت، تاريخ بروحه = لين آخر اليوم)، `Leave` (WorkerID, StartDate, EndDate, Status؛ cancel/reject ما ينحسب)، `Schedule` (WorkerIDs فيها IDs أو أسماء).
- التوفر: العاملة مشغولة من البداية لين البداية + الساعات + ساعة (Schedule وBotBookings.AssignedWorker، غير الملغي). الحجز الجديد بعد ياخذ ساعة زيادة. الاقتراح: كل نص ساعة بين First/LastBookingTime لمدة 14 يوم.
- `BotBookings`: BotBookingID … Status, Notes, AssignedWorker, WorkersCount, PaymentStatus, PaymentMethod, ReceiptLink, PaymentConfirmedBy, PaymentDate. الحجز الجديد: Status=Confirmed، PaymentStatus=Unpaid. التحديث (values:batchUpdate، RAW) مسموح بس لـ Status, Notes, PaymentStatus, PaymentMethod, ReceiptLink, PaymentDate، وبس صفوف رقم المرسل.
  - record_receipt: آخر حجز غير مدفوع للمرسل → Paid/Transfer/رابط/الوقت. update_booking: حجز المرسل اللي ما خلص → Changed/Cancelled + ملاحظة + تنبيه المالك.
  - 19/12: حذفت صف تجربة نهيان (WA-MXUIJM93) بطلب المالك؛ BotBookings فاضي الحين (بس العناوين).

## السواق والمالك
- كل حجز جديد: المالك توصله نفس رسالة السواق (قالب driver_booking) جاهزة للتحويل، وقت التأكيد (owner_copy).
- الإرسال: `POST https://api.kapso.ai/meta/whatsapp/v24.0/1613571115167110/messages` بقالب، ولو فشل يحاول رسالة نصية (توصل بس داخل 24 ساعة).
- القوالب في `templates.md`: `driver_booking` (en) و`owner_alert` (en)، Utility. المالك يقدمها لميتا.
- حجز اليوم، أو حجز باجر بعد 21:00: يرسل للسواق على طول. الباقي: Kapso Agent «Driver 9PM scheduler» (id `01a28e9b-0792-751f-8784-834c8bcbae46`، Haiku، بدون shell/web) بـ trigger `driver-9pm-dubai` (id `01a28e9b-645b-7232-93c4-4a1dc7b7eeea`، cron `0 21 * * *` Asia/Dubai، حد التكلفة 0.25$) يستدعي driver_digest عن طريق أداة Kapso `kapso-functions-run` (scopes: project:read, functions:read, functions:run بس). جربته 19/12 ونجح. كل حجز ينرسل ينكتب له «أُرسل للسواق» في Notes عشان ما يتكرر.
- القوالب بالإنجليزي الاثنين (طلب المالك). ما توافق ميتا عليها، الرسالة النصية تنرفض إذا الشخص ما راسل البوت آخر 24 ساعة (جربتها للمالك 19/12: رُفضت).

## متابعة السواق (25/12، **مكتوبة ومجربة محلياً، لسه ما انتشرت**)
- `driver_update` (أداة الـ agent، تعريفها `driver-tool.json`، وقسم البرومبت `driver-prompt.md`): dropped_off / finished / extended. الرقم من سياق الواتساب لازم يكون DriverWhatsApp (أو TestDriverWhatsApp لحجوزات Status=Test بس).
- `driver_followup` كل 5 دقايق من `functions/driver-followup.gs` (Apps Script، بدون رصيد AI): بعد النهاية بـ 15 دقيقة يسأل السواق، وبعدها بـ 15 ينبه DriverAlertWhatsApp، والعاملة ما تنحسب متوفرة باقي اليوم لين ينكتب FinishedAt.
- كود الحجز = آخر 4 خانات من BotBookingID، مكتوب في الأزرار. نافذة 24 ساعة محفوظة في KV (`seen:<phone>`)، وبراها القوالب 4 و5 في templates.md.
- الإلغاء (طلب المالك 25/12): إذا الحجز كان انرسل للسواق، ينرسل له إنه التغى (قالب 6)، وإذا فشل الإرسال ينبه المالك يتصل فيه. ما يحتاج الأعمدة الجديدة.
- التمديد ما يغير TotalAmount. يغطي BotBookings بس، مب Schedule (حجوزات بوس).
- الكود هني = الحي يوم 25/12 (phone id 727326063807304 + مراعاة الاستوديو + ساعات فاضية = 4) + هالإضافة. preamble.md وprompt.md **قديمين**: اسحب الحي قبل التعديل.
- ترتيب النشر:
  1. أعمدة جديدة آخر BotBookings: DroppedOffAt, EndTime, FinishedAt, DriverAskedAt, DriverAlertedAt، وبعدها Regenerate للجدول في AppSheet.
  2. Settings: DriverAlertWhatsApp = 971521788025، وTestDriverWhatsApp = رقم التجربة.
  3. القوالب 4 و5 و6 لميتا، ثم نشر الـ function، ثم الأداة والبرومبت، ثم Apps Script.
  4. تجربة كل الحالات من رقم التجربة، وبعدها رسالة لمحبوب.

## حالة النشر (27/12، 9:30 الصبح)
- **حي في Kapso:** كود `functions/sheets-booking.js` (آخر commit على الفرع)، والبرومبت مع `customer-driver-prompt.md` و`driver-prompt.md` و`live-memory-prompt.md`، والأدوات الثمان (save_booking فيها ad_price وextra_booking)، ومشغل حضور أشلي.
- **مب حي:** أعمدة متابعة السايق في BotBookings، القوالب، driver_followup.
- lookup_customer يرجع `upcoming_bookings`: من Schedule (H = CustomerID، I = DepartureTime ككسر من اليوم، من معادلة IMPORTRANGE في A2) مع driver_left ومن BotBookings بالرقم. save_booking يرفض `already_booked` لنفس اليوم إلا مع extra_booking=true.
- المحادثة الشغالة في Kapso تظل على البرومبت اللي بدت فيه، وما تشوف رسايل بدر. **Jump to node + Resume ما يحدثها** (تأكدت 27/12). الحل: Close conversation في الـ Inbox، والرسالة الجاية تبدا run جديد. ما يرسل شي للزبون.
- مهمة كلاود كل ساعة صارت تتخطى Pending.
- **صورة الوصول (27/12):** محبوب يطرش صورة البيت مع الأسامي على رقم الشغل ← `driver_update` event=arrived ← `arrivedPhoto` يرفع الصورة ويرسلها للزبون مرة وحدة (KV `arrived`، أو Schedule عمود J = WorkStart). الحجز ينعرف من الأسامي أو place. إذا الزبون ما كلم البوت آخر 24 ساعة، المالك ينتنبه يتأكد. lookup يرجع driver_last_drop بدون مكان الزبون الثاني.
- **نهاية الشغل (27/12):** `endCheck` داخل driver_followup (مجدول Kapso كل 10 دقايق): قبل النهاية (الوصول + الساعات) بـ 15 لين 25 دقيقة يسأل الزبون عن الزيادة. جوابه `update_booking` kind=finish/extend (التعريف الزايد في update-booking-extra.json)، والسايق ينخبر. KV `ends`. الساعات المفتوحة ما ينسأل عنها.
- **الحساب (27/12):** مهمة كلاود كل ساعة تكتب الساعات والمجموع من تقرير أشلي في الشيت الرئيسي وتحط Completed. Schedule فيه الحين لين العمود O (14 يوم)، وlookup يرجع `unpaid_bookings` (آخر 3 أيام، bill_ready بس إذا Completed).
- **BotNote:** أي رقم مكتوب فيه ينقبل كسعر خاص. لا تكتب فيه أرقام ثانية (وقت، ساعات)، اكتبها بالحروف.
- **27/12 الساعة 10:38:** driver_followup مجدول في Kapso كل 10 دقايق 9:00-22:50 («End of job check every 10 min»، تقريباً 5$ بالشهر). save_booking يرجع next_step عشان الزبون يوصله التأكيد قبل complete_task. ممنوع كتابة سبب السكوت للزبون (صار مرة بالإنجليزي). السايق يقرر منو يروح إذا وحدة إجازة. تذكير الدفع 12:37 صار بأسلوب بدر. **save_booking ياخذ السعر الخاص من BotNote بس، مب من Notes** (CUS187 كان 40 وانحسب 35).
- **الساعات المفتوحة (طلب بدر 27/12، حي):** رقم واضح = متفق عليه وينسأل قبل النهاية. ما قال أو «5 أو 6» = مفتوح: Notes فيها «الساعات مفتوحة» (أو «ما تحددت»)، وHours=4 بس عشان التوفر. ما ينسأل، والسايق يشوف Open time، وبدون مجموع، ومهمة كل ساعة تترك M وP فاضيين لين تقرير أشلي.
- **وقت الطلعة (طلب بدر 27/12، حي):** رسالة السايق فيها leave at: 30 دقيقة قبل في MBZ (بدال 15)، ساعة قبل برا، وجولة مجمعة 45 دقيقة.
- **صورة آشلي 11:05 ما تحولت (27/12):** الموديل سكت بدون driver_update. lookup_customer للسايق يرجع next_step يلزمه.
- **السكوت (27/12 12:24):** قاعدة complete_task خلت البوت يسكت عن «مرحبا» و«في خدم بالساعه». الحين الرد لازم، والسكوت في 3 حالات بس (live-memory-prompt.md)، وlookup_customer يرجع next_step يذكره.
- **تسريب الكلام الداخلي (27/12 12:37):** الموديل كتب لزبونة «I'll stay silent». الحل: أداة تاسعة `stay_silent` (stay-silent-tool.json) والسبب في reason. وضع tool_only ما يشتغل مع claude-sonnet-5-5. إذا تكرر: Decide node بدالة قبل الـ agent. extend يرجع total_aed.
- **البوابة (27/12 العصر):** Start → Decision (دالة save-booking، `gate()`) → AI Agent. `silent` بدون وصلة. يسكت 60 دقيقة بعد آخر رسالة من بدر (origin=business_app)، وعن الشكر والتفاعلات. أي خطأ = reply. الرجوع للقديم: اربط Start بالـ AI Agent على طول. اللوكيشن اللي يطرشه الزبون يروح للسايق من `passLocation`، حتى لو البوت ساكت.
- **BotOff (27/12، طلب بدر):** Settings `BotOff` = أرقام زباين مفصولة بفاصلة. البوت ما يرسل لهم أي شي (رد، صورة وصول، سؤال الزيادة)، والسايق توصله أشغالهم عادي. السكوت 60 دقيقة ما ينفع مع محادثة مفتوحة: الـ run الشغال ما يمر على البوابة، فلازم Close conversation.
- **التكلفة (27/12):** 7.40$ اليوم لـ 133 تشغيلة (قبلها 1.6$ باليوم). تقريباً 8 سنت لكل قراءة للتعليمات من جديد (33 ألف توكن، كانت 19 ألف الصبح)، ونص سنت لكل خطوة بعدها. Prompt Cache صار 1 hour بدل 5 minutes (9:45 المسا). كل تعديل على البرومبت أو الأدوات يعيد القراءة: اجمع التعديلات مرة وحدة. الخطوة الجاية: اختصار البرومبت للنص.
- **البرومبت الجديد (27/12 المسا، طلب بدر): `live-prompt.md` هو الحي** (15 ألف حرف بدل 40). الملفات القديمة (preamble, prompt, live-memory, driver, customer-driver) للأرشيف بس. أسرع تأكيد: يسأل عن الموعد والعنوان بس، بدون ملخص «أأكد لك؟»، والساعات والعدد والأدوات ما ينسأل عنهم. الرجوع للقديم: commit قبل هذا + النسخة في Kapso History.
- **بدر أكد = البوت يقرأ بس:** OWNER_HOLD = 12 ساعة. التسجيل والإرسال للسايق من مهمة كلاود كل ساعة. `NoReply` في Settings = أرقام العمال والموردين (ساكت، بدون تكلفة). MorningAsk فاضي: أشلي ما ينرسل لها شي.
- **رصيد Kapso:** 3.90$ يوم 27/12 العصر. إذا وصل صفر البوت يوقف. الدفع على بدر بس.
- handoff_to_human ممنوع مع الزباين (27/12): كان يوقف البوت عندهم للأبد. notify_owner بداله.

## التأكد من السايق (27/12، حي: DriverConfirm=all من 3:10 العصر، طلب بدر)
طلب المالك: البوت يكلم محبوب بداله قبل ما يأكد، لأن العاملة ممكن تغيب أو تداوم نص يوم.
- Settings `DriverConfirm`: off (الافتراضي) | today | all. مع today: حجوزات اليوم، وأي حجز يبدأ الساعة 5 العصر أو بعدها في أي يوم (`DriverConfirmFrom`، الافتراضي 17:00، طلب المالك 27/12). الحجز ينكتب `Pending` ويمسك العاملة، وينرسل للسايق Accept / Not available. بعد رده الـ function نفسها ترسل للزبون التأكيد والحسابات أو الاعتذار. لغة الزبون محفوظة في KV `lang:<id>`.
- السايق يقدر يكتب أسامي ثانية. إذا الزبون طالب عاملة بالاسم والسايق عطى غيرها، ما ينتأكد: ينسأل الزبون.
- `ask_driver` (تعريفها `ask-driver-tool.json`، قسم البرومبت `customer-driver-prompt.md`): eta / worker / car / today (الكل زاد وقت: السايق يقول متى تفضى وحدة، وإلا ينعرض على الزبون باجر). الأسئلة المفتوحة في KV `asks`. ممنوع بين 22:00 و07:00، وحد 6 أسئلة للزبون باليوم.
- KV `car`: منو في السيارة، ينوثق فيه 60 دقيقة، ولهن الأولوية في حجز يبدأ خلال ساعتين.
- وقت ما تفضى العاملة = النهاية + 30 دقيقة (الحجزين MBZ) / 60 / 90 (Settings `FarAreas`، أسامي مفصولة بفاصلة؛ ننتظر المالك يحددها).
- `driver_followup` ينبه المالك إذا السايق ما رد 10 دقايق. **لازم يكون شغال قبل DriverConfirm=today**، وإلا الزبون ممكن ينتظر بدون ما يدري حد.
- حضور الصبح (طلب المالك 27/12): Settings `MorningAsk` = `08:00` (فاضي = موقوف، `08:00 test` = لرقم السايق التجريبي). يسأل **أشلي** على `SupervisorWhatsApp` مرة، وينبه المالك بعد 30 دقيقة بدون رد. تقدر تحدث الحضور أي وقت باليوم. الغايبة ما تنحجز اليوم، ونص اليوم لين وقتها، وإذا عندها حجز ينبه المالك. محفوظ في KV `attendance` لليوم بس، بدون سبب. القالب 9. يعتمد على `driver_followup`.
  - هذا استثناء بطلب المالك من قاعدة «ما يراسل العاملات أبداً»: أشلي بس، وللحضور بس.
- سعر MBZ للزباين الجدد 40 (طلب المالك 27/12): سطر Prices `HourlyRateNew | Mohamed Bin Zayed City | 40 | New customers from CUS1838`. اللي قبل CUS1838 يظلون على 35. lookup يرجع سعر واحد لكل زبون. `ad_price=true` = شاف إعلان 140 القديم، 35 لحجز واحد. السطر ينكتب **بعد** نشر الـ function، وأداة save_booking تحتاج حقل ad_price (boolean).
- الخصومات موقوفة 27/12 (سطر Discounts = none، لأن العاملات ناقصات). القيمة القديمة: `Bani Yas / Shakhbout: min 40; Khalifa City: min 35`.
- مهمة كلاود كل ساعة تنسخ Confirmed بس من BotBookings (تعدلت 27/12).
- النشر: نفس ترتيب متابعة السواق، ومعاها القالبين 7 و8، وأداة ask_driver، وآخر شي DriverConfirm=today بعد التجربة من رقم التجربة.

## الملفات
- `preamble.md` + `prompt.md`: البرومبت (مطابق للحي، lock 45).
- `functions/sheets-booking.js`: كل الأدوات. `functions/sheets-booking.test.mjs`: `node functions/sheets-booking.test.mjs` (ينجح).
- `templates.md`.

## ننتظر من المالك
1. ميتا وافقت 19/12 على driver_booking وowner_alert وbooking_number_notice (ميتا حولت owner_alert لفئة Marketing). booking_number_notice للزبائن: المالك قال لا ترسله.
2. باقي: خصم الـ 3 أيام، برا أبوظبي، سياسة الإلغاء، coexistence لرقم الشركة الإماراتي.
3. تبويب README في الشيت يقول Status=New (قديم).

## أسلوب الرد (19/12: المالك ألغى بند 11، رجعنا للأسلوب القديم مثل محادثة نهيان)
الترتيب بالحرف في prompt.md القسم 6: تحية «وعليكم السلام، تفضل» / «هلا، تفضل» → «أوكي إن شاء الله، أي منطقة؟» → «أي يوم وكم الساعة؟» إذا ناقص → «الساعة X درهم. كم ساعة تبا؟» → «كم عاملة تحتاج؟» (+«وعليها توصيل 30 درهم» إذا أقل من 4) → الأدوات → اللوكيشن → رقم البيت (يتخطاهم للزبون المحفوظ) → ملخص ينتهي «أأكد لك؟» → بعد «نعم» save_booking ورسالة التأكيد بالحسابات. بدون إيموجي إلا 📅 ⏱️ 📍 💰 في الملخص بس (التوصيل/الأدوات/الخصم بين قوسين في سطر 💰)، بدون «آمر/حاضرين/حياك الله»، ما يسأل الاسم. الإيصال: «وصلنا الإيصال، مشكور».

## الخطوة الجاية
تجربة واتساب كاملة: حجز → تأكيد بالحسابات → صورة إيصال → إلغاء.
