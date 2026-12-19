# قوالب واتساب (Meta) للبوت

الاسم واللغة لازم يكونون **نفسهم بالضبط**، لأن الكود يرسل بهالأسماء. الفئة: **Utility**. على رقم البوت (+1 555-950-3401).
لين توافق ميتا، الكود يرسل نفس الكلام كرسالة عادية، وهذي توصل بس إذا الشخص راسل البوت آخر 24 ساعة.

## 1) driver_booking (English `en`): للسواق

```
New booking for the driver:
Date and time: {{1}}
Worker: {{2}}
Area and house: {{3}}
Location: {{4}}
Hours: {{5}}
Hourly rate: {{6}}
Cleaning tools: {{7}}
Customer phone: {{8}}
Please arrange the drop-off on time.
```

أمثلة القيم (Samples): `Sun 20/12/2026 10:00 am` · `REGINE` · `Al Bateen, house 9` · `https://maps.google.com/?q=24.45,54.37` · `4` · `35 AED` · `No` · `+971501234567`

## 2) owner_alert (Arabic `ar`): للمالك

```
تنبيه من بوت الواتساب: {{1}}
الزبون: {{2}}
الحجز: {{3}}
التفاصيل: {{4}}
راجع تبويب BotBookings في شيت البوت.
```

أمثلة القيم: `إلغاء حجز` · `منيرة +971501234567` · `20/12/2026 10:00 am - البطين` · `الزبون مسافر`
