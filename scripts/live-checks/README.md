# Home Base live checks

Boots a side Home Base on a spare port with its own temp data directory, then checks a bot reply, an approval hook, and a hidden Factory bot. It does not restart `homebased` or read `/var/lib/homebased`.

```bash
scripts/live-checks/run.sh
```

`CURSOR_API_KEY` is read from the environment when it is set and is never printed. With no key, that command runs stub mode (no model calls). `--live` refuses to start without the variable. `--stub` forces the stub runtime even if a key is set, and the child process does not receive the key.

Each check writes `scripts/live-checks/out/<stamp>-<check>.json` and a matching `.md` (PASS, FAIL, or STUB). `HOMEBASE_BOT_FIRST_TOKEN_MS` (default 90000) is the live first-token limit. `HOMEBASE_BOT_REPLY_MS` (default 180000) is the live run limit.
