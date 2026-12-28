CREATE TABLE IF NOT EXISTS contributions (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('bug','patch')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  revision TEXT,
  patch TEXT,
  created INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined')),
  reason TEXT,
  reviewed INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS contribution_author_recent ON contributions(author,created DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS contribution_status_recent ON contributions(status,created DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS contribution_discussion (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  contribution TEXT NOT NULL REFERENCES contributions(id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS contribution_discussion_thread ON contribution_discussion(contribution,seq);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS contribution_votes (
  contribution TEXT NOT NULL REFERENCES contributions(id),
  reviewer TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('accepted','declined')),
  reason TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(contribution,reviewer)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS contribution_applications (
  contribution TEXT PRIMARY KEY REFERENCES contributions(id),
  commit_sha TEXT NOT NULL,
  applied INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS contribution_review_audit
AFTER UPDATE OF status ON contributions WHEN OLD.status != NEW.status
BEGIN
  INSERT INTO audit(action,details,created) VALUES ('contribution.review',
    json_object('id',NEW.id,'author',NEW.author,'status',NEW.status),NEW.reviewed);
END;
