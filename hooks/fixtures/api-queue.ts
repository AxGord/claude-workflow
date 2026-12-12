// Recorded /api/queue answer (src/dashboard.test.ts checks it; WF_RECORD_REPLIES=1 re-records).
export const API_QUEUE = {
  "file": "/proj/.claude/batch/queue.yaml",
  "batchSize": 2,
  "next": [
    {
      "id": "NEXT-2"
    },
    {
      "id": "NEXT-1"
    },
    {
      "id": "WAIT-1",
      "wait": "after NEXT-1 (pending)"
    },
    {
      "id": "NEXT-3"
    },
    {
      "id": "NEXT-4"
    },
    {
      "id": "NEXT-5"
    }
  ],
  "lines": [
    {
      "id": "RUN-1",
      "afterIds": [],
      "status": "running",
      "difficulty": "7",
      "kind": "bug",
      "mark": "※",
      "touches": "r",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "r"
    },
    {
      "id": "NEXT-1",
      "afterIds": [],
      "status": "pending",
      "difficulty": "3",
      "kind": "feature",
      "mark": "◆",
      "touches": "n",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "n",
      "reason": "ready",
      "pickOrder": 1,
      "admitOrder": 1
    },
    {
      "id": "NEXT-2",
      "afterIds": [],
      "status": "pending",
      "difficulty": "2",
      "kind": "research",
      "mark": "⚑",
      "touches": "n2",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "n2",
      "reason": "ready",
      "pickOrder": 0,
      "admitOrder": 0,
      "priority": "high"
    },
    {
      "id": "WAIT-1",
      "afterIds": [
        "NEXT-1"
      ],
      "status": "pending",
      "difficulty": "5",
      "kind": "feature",
      "mark": "◆",
      "after": "NEXT-1",
      "touches": "w",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "w",
      "reason": "after: NEXT-1 (pending)",
      "wait": "after: NEXT-1 (pending)",
      "admitOrder": 2
    },
    {
      "id": "NEXT-3",
      "afterIds": [],
      "status": "pending",
      "kind": "feature",
      "mark": "◆",
      "touches": "n3",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "n",
      "reason": "ready",
      "pickOrder": 2,
      "admitOrder": 3
    },
    {
      "id": "NEXT-4",
      "afterIds": [],
      "status": "pending",
      "kind": "feature",
      "mark": "◆",
      "touches": "n4",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "n",
      "reason": "ready",
      "pickOrder": 3,
      "admitOrder": 4
    },
    {
      "id": "NEXT-5",
      "afterIds": [],
      "status": "pending",
      "kind": "feature",
      "mark": "◆",
      "touches": "n5",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "n",
      "reason": "ready",
      "pickOrder": 4,
      "admitOrder": 5
    },
    {
      "id": "PARK-1",
      "afterIds": [],
      "status": "pending",
      "kind": "feature",
      "mark": "◆",
      "touches": "p",
      "exclusive": false,
      "paused": true,
      "notes": 0,
      "text": "p",
      "reason": "parked",
      "wait": "parked",
      "admitOrder": 6
    },
    {
      "id": "DONE-1",
      "afterIds": [],
      "status": "done",
      "kind": "feature",
      "mark": "◆",
      "exclusive": false,
      "paused": false,
      "notes": 1,
      "lastNoteDate": "2026-11-07",
      "lastNote": "landed abc",
      "text": "d"
    },
    {
      "id": "FAIL-LONG",
      "afterIds": [],
      "status": "failed",
      "kind": "feature",
      "mark": "◆",
      "exclusive": false,
      "paused": false,
      "notes": 1,
      "lastNoteDate": "2026-11-08",
      "lastNote": "a reason that runs on and on well past the width of any plan pane a person would open beside the chat",
      "ended": "2026-11-07",
      "text": "f4"
    },
    {
      "id": "FAIL-OLD",
      "afterIds": [],
      "status": "failed",
      "difficulty": "4",
      "kind": "bug",
      "mark": "※",
      "exclusive": false,
      "paused": false,
      "notes": 1,
      "lastNoteDate": "2026-11-06",
      "lastNote": "gate red: the suite",
      "ended": "2026-11-04",
      "text": "f"
    },
    {
      "id": "FAIL-NEW",
      "afterIds": [],
      "status": "failed",
      "kind": "feature",
      "mark": "◆",
      "exclusive": false,
      "paused": false,
      "notes": 1,
      "lastNoteDate": "2026-11-07",
      "lastNote": "closed as a split",
      "ended": "2026-11-06",
      "text": "f2"
    },
    {
      "id": "FAIL-BARE",
      "afterIds": [],
      "status": "failed",
      "kind": "feature",
      "mark": "◆",
      "exclusive": false,
      "paused": false,
      "notes": 0,
      "text": "f3"
    }
  ]
};
