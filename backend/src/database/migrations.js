import { db, now } from './index.js';

const migrations = [
  {
    version: '001_whatsapp_messages',
    apply() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS processed_messages (
          message_id TEXT PRIMARY KEY,
          sender_jid TEXT,
          received_at TEXT NOT NULL,
          processed_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS whatsapp_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id TEXT NOT NULL UNIQUE,
          remote_jid TEXT NOT NULL,
          sender_jid TEXT,
          direction TEXT NOT NULL,
          body TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_sender ON whatsapp_messages(sender_jid, created_at);
      `);
    }
  },
  {
    version: '002_member_whatsapp_identities',
    apply() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS member_whatsapp_identities (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          member_id INTEGER NOT NULL,
          jid TEXT NOT NULL UNIQUE,
          phone_number TEXT,
          source TEXT NOT NULL DEFAULT 'MESSAGE',
          verified_at TEXT NOT NULL,
          FOREIGN KEY(member_id) REFERENCES members(id)
        );
        CREATE INDEX IF NOT EXISTS idx_member_whatsapp_identities_member ON member_whatsapp_identities(member_id);
        CREATE INDEX IF NOT EXISTS idx_member_whatsapp_identities_phone ON member_whatsapp_identities(phone_number);
      `);
    }
  },
  {
    version: '003_backfill_member_whatsapp_identities',
    apply() {
      const members = db.prepare(`SELECT id,phone_number,whatsapp_jid FROM members WHERE phone_number IS NOT NULL AND phone_number<>''`).all();
      const updateJid = db.prepare('UPDATE members SET whatsapp_jid=?,updated_at=? WHERE id=?');
      const insertIdentity = db.prepare(`INSERT OR IGNORE INTO member_whatsapp_identities
        (member_id,jid,phone_number,source,verified_at) VALUES (?,?,?,?,?)`);
      for (const member of members) {
        const variants = new Set([member.phone_number]);
        if (member.phone_number.startsWith('55') && member.phone_number.length === 13 && member.phone_number[4] === '9') {
          variants.add(`${member.phone_number.slice(0, 4)}${member.phone_number.slice(5)}`);
        }
        if (member.phone_number.startsWith('55') && member.phone_number.length === 12) {
          variants.add(`${member.phone_number.slice(0, 4)}9${member.phone_number.slice(4)}`);
        }
        const canonicalJid = member.whatsapp_jid || `${member.phone_number}@s.whatsapp.net`;
        if (!member.whatsapp_jid) updateJid.run(canonicalJid, now(), member.id);
        variants.add(canonicalJid.split('@')[0]);
        for (const phone of variants) insertIdentity.run(member.id, `${phone}@s.whatsapp.net`, member.phone_number, 'MIGRATION', now());
      }
    }
  },
  {
    version: '004_bot_passes',
    apply() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_passes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          competency_id INTEGER NOT NULL,
          member_id INTEGER NOT NULL,
          passed_at TEXT NOT NULL,
          UNIQUE(competency_id, member_id),
          FOREIGN KEY(competency_id) REFERENCES competencies(id),
          FOREIGN KEY(member_id) REFERENCES members(id)
        );
      `);
    }
  },
  {
    version: '005_marking_turns',
    apply() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS marking_turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          member_id INTEGER NOT NULL,
          deadline_at TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_by INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          closed_at TEXT,
          FOREIGN KEY(member_id) REFERENCES members(id),
          FOREIGN KEY(created_by) REFERENCES users(id)
        );
        CREATE INDEX IF NOT EXISTS idx_marking_turns_active ON marking_turns(active, created_at DESC);
      `);
    }
  },
  {
    version: '006_marking_deadlines',
    apply() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS marking_deadlines (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          member_id INTEGER NOT NULL UNIQUE,
          deadline_at TEXT NOT NULL,
          updated_by INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY(member_id) REFERENCES members(id),
          FOREIGN KEY(updated_by) REFERENCES users(id)
        );
        CREATE INDEX IF NOT EXISTS idx_marking_deadlines_deadline ON marking_deadlines(deadline_at);
      `);
    }
  },
  {
    version: '007_schedule_pdf_column_releases',
    apply() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_pdf_column_releases (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          competency_id INTEGER NOT NULL,
          service_date TEXT NOT NULL,
          third_column_open INTEGER NOT NULL DEFAULT 0,
          fourth_column_open INTEGER NOT NULL DEFAULT 0,
          updated_by INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(competency_id, service_date),
          FOREIGN KEY(competency_id) REFERENCES competencies(id),
          FOREIGN KEY(updated_by) REFERENCES users(id)
        );
        CREATE INDEX IF NOT EXISTS idx_schedule_pdf_columns_competency ON schedule_pdf_column_releases(competency_id, service_date);
      `);
    }
  },
  {
    version: '008_two_positions_per_shift',
    apply() {
      const overloaded = db.prepare(`SELECT s.id FROM service_slots s
        LEFT JOIN assignments a ON a.service_slot_id=s.id AND a.status='CONFIRMED'
        GROUP BY s.id HAVING COUNT(a.id)>2 LIMIT 1`).get();
      if (overloaded) throw new Error(`O horário ${overloaded.id} possui mais de dois militares e precisa ser revisado.`);
      db.prepare('UPDATE service_slots SET minimum_required=2,normal_capacity=2,current_capacity=2,updated_at=?').run(now());
      const settings = db.prepare(`INSERT INTO system_settings (key,value,updated_at) VALUES (?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`);
      settings.run('default_minimum_required', '2', now());
      settings.run('default_normal_capacity', '2', now());
    }
  },
  {
    version: '009_column_rounds',
    apply() {
      db.prepare(`UPDATE service_slots SET minimum_required=2,normal_capacity=2,current_capacity=CASE
        WHEN EXISTS (SELECT 1 FROM schedule_pdf_column_releases r
          WHERE r.competency_id=service_slots.competency_id AND r.service_date=service_slots.service_date
            AND r.fourth_column_open=1) THEN 4
        WHEN EXISTS (SELECT 1 FROM schedule_pdf_column_releases r
          WHERE r.competency_id=service_slots.competency_id AND r.service_date=service_slots.service_date
            AND r.third_column_open=1) THEN 3
        ELSE 2 END,updated_at=?`).run(now());
      db.prepare(`INSERT OR IGNORE INTO system_settings (key,value,updated_at)
        VALUES ('bot_active_marking_column','2',?)`).run(now());
    }
  },
  {
    version: '010_member_monthly_hour_limit',
    apply() {
      const columns = db.prepare('PRAGMA table_info(members)').all();
      if (!columns.some((column) => column.name === 'monthly_hour_limit')) {
        db.exec('ALTER TABLE members ADD COLUMN monthly_hour_limit INTEGER');
      }
    }
  },
  {
    version: '011_member_hour_limit_exempt',
    apply() {
      const columns = db.prepare('PRAGMA table_info(members)').all();
      if (!columns.some((column) => column.name === 'hour_limit_exempt')) {
        db.exec('ALTER TABLE members ADD COLUMN hour_limit_exempt INTEGER NOT NULL DEFAULT 0');
      }
    }
  },
  {
    version: '012_position_one_is_ordinary',
    apply() {
      db.exec(`CREATE TABLE IF NOT EXISTS ordinary_rotations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id INTEGER NOT NULL,
        position_number INTEGER NOT NULL CHECK(position_number IN (1,2)),
        anchor_date TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(member_id,position_number),
        FOREIGN KEY(member_id) REFERENCES members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_ordinary_rotations_active
        ON ordinary_rotations(active,position_number);`);
      db.prepare(`UPDATE assignments SET service_type='ORDINARY',updated_at=?
        WHERE position_number=1 AND status='CONFIRMED'`).run(now());
      const stamp = now();
      db.prepare(`WITH member_anchors AS (
          SELECT a.member_id,a.position_number,MAX(s.service_date) AS anchor_date
          FROM assignments a JOIN service_slots s ON s.id=a.service_slot_id
          WHERE a.status='CONFIRMED' AND a.service_type='ORDINARY' AND a.position_number IN (1,2)
          GROUP BY a.member_id,a.position_number
        ), position_latest AS (
          SELECT position_number,MAX(anchor_date) AS latest_date
          FROM member_anchors GROUP BY position_number
        )
        INSERT OR IGNORE INTO ordinary_rotations
          (member_id,position_number,anchor_date,active,created_at,updated_at)
        SELECT a.member_id,a.position_number,a.anchor_date,1,?,?
        FROM member_anchors a JOIN position_latest p ON p.position_number=a.position_number
        WHERE julianday(a.anchor_date)>=julianday(p.latest_date)-4`).run(stamp, stamp);
    }
  },
  {
    version: '013_generated_competencies',
    apply() {
      const columns = db.prepare('PRAGMA table_info(competencies)').all();
      if (!columns.some((column) => column.name === 'generated_at')) {
        db.exec('ALTER TABLE competencies ADD COLUMN generated_at TEXT');
      }
      db.prepare(`UPDATE competencies SET generated_at=COALESCE(generated_at,updated_at)
        WHERE generated_at IS NULL AND EXISTS (
          SELECT 1 FROM service_slots s JOIN assignments a ON a.service_slot_id=s.id
          WHERE s.competency_id=competencies.id AND a.status='CONFIRMED'
        )`).run();
    }
  },
  {
    version: '014_one_member_per_shift',
    apply() {
      // Mantém a marcação ordinária (quando houver) ou a mais antiga e
      // remove apenas repetições do mesmo militar dentro do mesmo turno.
      db.exec(`DELETE FROM assignments
        WHERE status='CONFIRMED' AND EXISTS (
          SELECT 1 FROM assignments preferred
          WHERE preferred.service_slot_id=assignments.service_slot_id
            AND preferred.member_id=assignments.member_id
            AND preferred.status='CONFIRMED'
            AND (
              CASE preferred.service_type WHEN 'ORDINARY' THEN 0 ELSE 1 END
                < CASE assignments.service_type WHEN 'ORDINARY' THEN 0 ELSE 1 END
              OR (
                preferred.service_type=assignments.service_type
                AND preferred.id<assignments.id
              )
            )
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_assignments_one_member_per_confirmed_shift
          ON assignments(service_slot_id,member_id)
          WHERE status='CONFIRMED';`);
    }
  },
  {
    version: '015_assignment_display_prefix',
    apply() {
      const columns = db.prepare('PRAGMA table_info(assignments)').all();
      if (!columns.some((column) => column.name === 'display_prefix')) {
        db.exec('ALTER TABLE assignments ADD COLUMN display_prefix TEXT');
      }
    }
  },
  {
    version: '016_member_ordinary_eligible',
    apply() {
      const columns = db.prepare('PRAGMA table_info(members)').all();
      if (!columns.some((column) => column.name === 'ordinary_eligible')) {
        db.exec('ALTER TABLE members ADD COLUMN ordinary_eligible INTEGER NOT NULL DEFAULT 1');
      }
    }
  },
  {
    version: '017_five_wing_planning',
    apply() {
      const stamp = now();
      const insert = db.prepare('INSERT OR IGNORE INTO wings (name,code,created_at,updated_at) VALUES (?,?,?,?)');
      for (let number = 1; number <= 5; number += 1) insert.run(`Ala ${number}`, `ALA-${number}`, stamp, stamp);
      db.exec(`CREATE TABLE IF NOT EXISTS wing_cycle_rules (
        effective_month TEXT PRIMARY KEY, reference_date TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('CONTINUOUS','MONTHLY_RESET')),
        updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wing_memberships (
        id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL REFERENCES members(id),
        wing_id INTEGER NOT NULL REFERENCES wings(id), position_number INTEGER NOT NULL CHECK(position_number IN (1,2)),
        effective_month TEXT NOT NULL, updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL,
        UNIQUE(member_id,effective_month)
      );
      CREATE INDEX IF NOT EXISTS idx_wing_membership_month ON wing_memberships(effective_month,member_id);
      CREATE TABLE IF NOT EXISTS wing_month_overrides (
        competency_id INTEGER NOT NULL REFERENCES competencies(id), member_id INTEGER NOT NULL REFERENCES members(id),
        wing_id INTEGER NOT NULL REFERENCES wings(id), position_number INTEGER NOT NULL CHECK(position_number IN (1,2)),
        from_date TEXT NOT NULL,
        updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL,
        PRIMARY KEY(competency_id,member_id,from_date)
      );`);
    }
  },
  {
    version: '018_continuous_wings_only',
    apply() {
      const original = db.prepare('SELECT reference_date FROM wing_cycle_rules ORDER BY effective_month LIMIT 1').get();
      if (original) db.prepare("UPDATE wing_cycle_rules SET mode='CONTINUOUS',reference_date=?,updated_at=?")
        .run(original.reference_date, now());
      db.exec(`CREATE TRIGGER IF NOT EXISTS wing_cycle_continuous_insert BEFORE INSERT ON wing_cycle_rules
        WHEN NEW.mode<>'CONTINUOUS' BEGIN SELECT RAISE(ABORT, 'O ciclo das alas deve ser continuo'); END;
        CREATE TRIGGER IF NOT EXISTS wing_cycle_continuous_update BEFORE UPDATE ON wing_cycle_rules
        WHEN NEW.mode<>'CONTINUOUS' BEGIN SELECT RAISE(ABORT, 'O ciclo das alas deve ser continuo'); END;`);
    }
  },
  {
    version: '019_whatsapp_command_history',
    apply() {
      db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_command_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, group_jid TEXT NOT NULL, actor_member_id INTEGER NOT NULL,
        message_id TEXT NOT NULL UNIQUE, command_text TEXT NOT NULL, permission TEXT NOT NULL,
        completed_at TEXT, undone_at TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_command_undo ON whatsapp_command_history(group_jid,actor_member_id,id DESC);
      CREATE TABLE IF NOT EXISTS whatsapp_command_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, command_id INTEGER NOT NULL REFERENCES whatsapp_command_history(id) ON DELETE CASCADE,
        table_name TEXT NOT NULL, key_json TEXT NOT NULL, before_json TEXT, after_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_command_changes ON whatsapp_command_changes(command_id,id);`);
    }
  },
  {
    version: '020_optional_wing_membership',
    apply() {
      // A dated pair of NULLs records a withdrawal without losing earlier months or moves.
      db.exec(`CREATE TABLE wing_memberships_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT, member_id INTEGER NOT NULL REFERENCES members(id),
        wing_id INTEGER REFERENCES wings(id), position_number INTEGER CHECK(position_number IN (1,2)),
        effective_month TEXT NOT NULL, updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL,
        CHECK ((wing_id IS NULL) = (position_number IS NULL)), UNIQUE(member_id,effective_month)
      );
      INSERT INTO wing_memberships_new SELECT id,member_id,wing_id,position_number,effective_month,updated_by,updated_at FROM wing_memberships;
      DROP TABLE wing_memberships;
      ALTER TABLE wing_memberships_new RENAME TO wing_memberships;
      CREATE INDEX idx_wing_membership_month ON wing_memberships(effective_month,member_id);
      CREATE TABLE wing_month_overrides_new (
        competency_id INTEGER NOT NULL REFERENCES competencies(id), member_id INTEGER NOT NULL REFERENCES members(id),
        wing_id INTEGER REFERENCES wings(id), position_number INTEGER CHECK(position_number IN (1,2)),
        from_date TEXT NOT NULL, updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL,
        CHECK ((wing_id IS NULL) = (position_number IS NULL)), PRIMARY KEY(competency_id,member_id,from_date)
      );
      INSERT INTO wing_month_overrides_new SELECT competency_id,member_id,wing_id,position_number,from_date,updated_by,updated_at FROM wing_month_overrides;
      DROP TABLE wing_month_overrides;
      ALTER TABLE wing_month_overrides_new RENAME TO wing_month_overrides;`);
    }
  },
  {
    version: '021_member_hours_report_visibility',
    apply() {
      db.exec(`CREATE TABLE IF NOT EXISTS hidden_hours_report_members (
        member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE
      );`);
    }
  }
];

export function runMigrations() {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const alreadyApplied = db.prepare('SELECT 1 FROM schema_migrations WHERE version=?');
  const register = db.prepare('INSERT INTO schema_migrations (version,applied_at) VALUES (?,?)');
  let applied = 0;
  for (const migration of migrations) {
    if (alreadyApplied.get(migration.version)) continue;
    db.transaction(() => { migration.apply(); register.run(migration.version, now()); })();
    applied += 1;
  }
  return applied;
}
