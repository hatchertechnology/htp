#!/usr/bin/env python3
"""Print the scanner's own record of one scan. Only reads, also while the scanner runs or is frozen."""
import json
import sqlite3
import sys
from pathlib import Path

uri = Path(sys.argv[1]).resolve().as_uri() + '?mode=ro'
db = sqlite3.connect(uri, uri=True)
row = db.execute(
    'select state, scan, delivery_state, starts, (select count(*) from frontier where job_id = jobs.id and page is not null)'
    ' from jobs where id = ?', (sys.argv[2],)).fetchone()
if row is None:
    raise SystemExit('the scanner has no such scan')
print(json.dumps(dict(zip(('state', 'scan', 'delivery', 'starts', 'saved'), row))))
