import dotenv from 'dotenv';
import { and, eq, inArray } from 'drizzle-orm';
import { db, disconnectDatabase, permissions, rolePermissions, roles } from '../src/app/database';
import { permissionDefinitions, rolePermissionMatrix } from './access-control';

dotenv.config();

/**
 * ADDITIVE access-control sync: inserts permissions and role grants that the
 * catalogue (access-control.ts) defines but the database lacks. It never
 * deletes or renames anything, so it is safe on a live database.
 *
 *   npm run db:sync:access              apply
 *   npm run db:sync:access -- --dry-run report only
 */
const dryRun = process.argv.includes('--dry-run');

async function main(): Promise<void> {
  const existing = await db
    .select({ id: permissions.permissionId, name: permissions.permissionName })
    .from(permissions);
  const permissionIds = new Map(existing.map((row) => [row.name, row.id]));

  const missingPermissions = permissionDefinitions.filter((def) => !permissionIds.has(def.name));
  if (missingPermissions.length > 0 && !dryRun) {
    await db.insert(permissions).values(
      missingPermissions.map((def) => ({
        permissionName: def.name,
        module: def.module,
        description: def.description,
      })),
    );
    const inserted = await db
      .select({ id: permissions.permissionId, name: permissions.permissionName })
      .from(permissions)
      .where(inArray(permissions.permissionName, missingPermissions.map((def) => def.name)));
    for (const row of inserted) permissionIds.set(row.name, row.id);
  }

  const roleRows = await db.select({ id: roles.roleId, name: roles.roleName }).from(roles);
  const roleIds = new Map(roleRows.map((row) => [row.name, row.id]));

  const report: string[] = [];
  let grantCount = 0;
  for (const [roleName, wanted] of Object.entries(rolePermissionMatrix)) {
    const roleId = roleIds.get(roleName);
    if (roleId === undefined) {
      report.push(`role ${roleName}: missing in database, skipped`);
      continue;
    }
    const held = await db
      .select({ name: permissions.permissionName })
      .from(rolePermissions)
      .innerJoin(permissions, eq(permissions.permissionId, rolePermissions.permissionId))
      .where(eq(rolePermissions.roleId, roleId));
    const heldNames = new Set(held.map((row) => row.name));
    const missing = wanted.filter((name) => !heldNames.has(name));
    if (missing.length === 0) continue;

    report.push(`role ${roleName}: +${missing.length} (${missing.join(', ')})`);
    grantCount += missing.length;
    if (dryRun) continue;
    for (const name of missing) {
      const permissionId = permissionIds.get(name);
      if (permissionId === undefined) throw new Error(`Permission ${name} has no id.`);
      const already = await db
        .select({ roleId: rolePermissions.roleId })
        .from(rolePermissions)
        .where(and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permissionId, permissionId)));
      if (already.length === 0) await db.insert(rolePermissions).values({ roleId, permissionId });
    }
  }

  // Permissions travel in the access token: signed-in users pick up new grants
  // at their next token refresh or sign-in.
  // eslint-disable-next-line no-console
  console.log(
    [
      `${dryRun ? 'DRY RUN: ' : ''}${missingPermissions.length} permission(s) added, ${grantCount} grant(s) added.`,
      ...missingPermissions.map((def) => `  permission ${def.name}`),
      ...report.map((line) => `  ${line}`),
    ].join('\n'),
  );
}

main()
  .catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDatabase();
  });
