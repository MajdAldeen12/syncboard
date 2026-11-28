-- The public demo board. Its id is DEMO_BOARD_ROW_ID in src/demo-board.ts;
-- the sync server room named "demo" is stored under it. The row has no
-- owner and no snapshot: the sync server writes the snapshot from the seed
-- the first time anyone opens the board.
INSERT INTO "boards" ("id", "title", "is_demo")
VALUES ('e7725a36-f1cd-4cfd-8307-5c8dc42ed46e', 'Demo board', true)
ON CONFLICT ("id") DO NOTHING;
