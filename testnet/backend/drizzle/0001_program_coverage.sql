CREATE TABLE program_coverage (
  program TEXT NOT NULL PRIMARY KEY,
  seed_slot INTEGER NOT NULL,
  verified_slot INTEGER NOT NULL
);
