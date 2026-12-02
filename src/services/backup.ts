/** Written into every backup file, so a restore can tell a MISU backup from any other JSON. */
export const BACKUP_FORMAT = 'misu-stall-backup/1';

/** Login accounts hold password hashes and stay with the database they belong to. */
export const SKIPPED_COLLECTIONS = ['users'];
