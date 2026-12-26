# WhatsApp templates (Meta) for the bot

Submit both on the bot number (+1 555-950-3401). The **name** and **language** must match exactly, because the code sends with them.
Until Meta approves them, the code falls back to a plain message, which only arrives if that person messaged the bot in the last 24 hours.

## 1) Driver

- Name: `driver_booking`
- Category: Utility
- Language: English (`en`)
- Body:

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

| Variable | Sample |
| --- | --- |
| {{1}} | Sun 20/12/2026 10:00 am |
| {{2}} | REGINE |
| {{3}} | Al Bateen, house 9 |
| {{4}} | https://maps.google.com/?q=24.45,54.37 |
| {{5}} | 4 |
| {{6}} | 35 AED |
| {{7}} | No |
| {{8}} | +971501234567 |

## 2) Owner alert

- Name: `owner_alert`
- Category: Utility
- Language: English (`en`)
- Body:

```
WhatsApp bot alert: {{1}}
Customer: {{2}}
Booking: {{3}}
Details: {{4}}
Please check the BotBookings tab in the bot sheet.
```

| Variable | Sample |
| --- | --- |
| {{1}} | Booking cancelled |
| {{2}} | Munira +971501234567 |
| {{3}} | 20/12/2026 10:00 am - Al Bateen |
| {{4}} | Customer is travelling |

{{1}} is one of: `Booking cancelled`, `Booking change request`, `Customer needs attention`. {{4}} is written by the bot and may be in Arabic.

## 3) Customer notice (Marketing, sent from the bot number to existing customers)

- Name: `booking_number_notice`
- Category: Marketing
- Language: Arabic (`ar`)
- Meta id 1868072211022333, submitted 19/12/2026
- Body (no variables):

```
السلام عليكم، معك الحل السريع لخدمات التنظيف.
الحين تقدر تعرف الأسعار وتحجز عاملة على هذا الرقم مباشرة، ويرد عليك على مدار الساعة.
للاستفسار: 0508197010
```

- Quick reply button: «ابا احجز» (tapping it messages the bot and starts a booking).

## 4) Driver booking with buttons

- Name: `driver_booking_buttons` · Category: Utility · Language: English (`en`)
- Body: same as `driver_booking` above, with the last line replaced by:

```
Booking code: {{9}}
Please press a button when the status changes.
```

- {{9}} sample: `6T52`
- Quick reply buttons, in this order: `Dropped off`, `Finished`, `Extended`

## 5) Driver finish check

- Name: `driver_finish_check` · Category: Utility · Language: English (`en`)
- Body:

```
Is {{1}} finished?
Booking {{2}} in {{3}}, end time {{4}}.
Please press a button to update.
```

- Samples: `JONNA`, `6T52`, `Al Bateen`, `2:00 pm`
- Quick reply buttons, in this order: `Finished`, `Extended`

## 6) Driver booking cancelled

- Name: `driver_booking_cancelled` · Category: Utility · Language: English (`en`) · no buttons
- Body:

```
This booking is CANCELLED:
Date and time: {{1}}
Worker: {{2}}
Area and house: {{3}}
Booking code: {{4}}
Please do not go to this customer.
```

- Samples: `Fri 25/12/2026 4:00 pm`, `REGINE, SHARELIN`, `Al Shamkha, house 25`, `6T52`

## 7) Driver booking request (before confirming)

- Name: `driver_booking_request` · Category: Utility · Language: English (`en`)
- Body:

```
Booking request, not confirmed yet:
Date and time: {{1}}
Worker: {{2}}
Area and house: {{3}}
Workers needed: {{4}}
Booking code: {{5}}
Are they available? You can also write other names.
```

- Samples: `Sun 27/12/2026 2:00 pm`, `REGINE`, `Al Falah, house 38`, `1`, `6T52`
- Quick reply buttons, in this order: `Accept`, `Not available`

## 8) Question to the driver

- Name: `driver_question` · Category: Utility · Language: English (`en`)
- Body:

```
Question from the office: {{1}}
Code: {{2}}
Please answer here.
```

- Samples: `Is REGINE available on Sun 27/12/2026 10:00 am? A customer is asking for her.`, `K4TZ`
- Quick reply buttons, in this order: `Yes`, `No`
- The code sends button payloads only for the yes/no question. For the others the buttons show but the driver writes his answer.

## 9) Morning attendance

- Name: `morning_attendance` · Category: Utility · Language: English (`en`)
- Body:

```
Good morning. Attendance for {{1}}: who is working today, who is off, who is absent, and who is working only half day? Please write the names.
```

- Sample: `Sun 27/12/2026`
- No buttons
