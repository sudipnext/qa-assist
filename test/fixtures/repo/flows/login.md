---
id: login
title: User signs in, exports data and signs out
tags: [smoke, core]
requires: [QA_USER, QA_PASSWORD]
---
## Steps
1. Open /login and fill in QA_USER / QA_PASSWORD
2. Sign in
3. Open Export and download the CSV
4. Sign out
## What good looks like
- Dashboard shows "Signed in as <user>" and the user's avatar
- The CSV has a header row
- After sign out: back on the home page
## Watch for
- Broken avatar image, console errors on the dashboard
