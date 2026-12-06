import { and, asc, eq, notInArray } from 'drizzle-orm';
import { db } from '../../../app/database';
import { labImages } from '../../../app/database/schema';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbOrTx = typeof db | Tx;

export type LabImageRow = typeof labImages.$inferSelect;

export interface LabImageInsert {
  name: string;
  reference: string;
  toolchain: string;
  description: string | null;
  shellUser: 'student' | 'root';
  exposedPorts: Array<{ port: number; label: string }> | null;
  requiresSysbox: boolean;
  isActive: boolean;
}

/** Data access for `lab_images`, the toolchain images labs and terminal quizzes run. */
export class LabImageRepository {
  async listAll(tx: DbOrTx = db): Promise<LabImageRow[]> {
    return tx.select().from(labImages).orderBy(asc(labImages.name));
  }

  async findById(imageId: number, tx: DbOrTx = db): Promise<LabImageRow | null> {
    const rows = await tx.select().from(labImages).where(eq(labImages.imageId, imageId)).limit(1);
    return rows[0] ?? null;
  }

  async findByReference(reference: string, tx: DbOrTx = db): Promise<LabImageRow | null> {
    const rows = await tx.select().from(labImages).where(eq(labImages.reference, reference)).limit(1);
    return rows[0] ?? null;
  }

  async findByName(name: string, tx: DbOrTx = db): Promise<LabImageRow | null> {
    const rows = await tx.select().from(labImages).where(eq(labImages.name, name)).limit(1);
    return rows[0] ?? null;
  }

  async insert(input: LabImageInsert, tx: DbOrTx = db): Promise<number> {
    const inserted = await tx.insert(labImages).values(input);
    const id = inserted[0]?.insertId;
    if (!id) {
      throw new Error('lab_images insert returned no id');
    }
    return id;
  }

  async update(imageId: number, fields: Partial<LabImageRow>, tx: DbOrTx = db): Promise<void> {
    await tx.update(labImages).set(fields).where(eq(labImages.imageId, imageId));
  }

  /** Deactivates every active image whose reference is not in `references`. */
  async deactivateMissing(references: string[], tx: DbOrTx = db): Promise<void> {
    await tx
      .update(labImages)
      .set({ isActive: false })
      .where(
        and(
          eq(labImages.isActive, true),
          references.length > 0 ? notInArray(labImages.reference, references) : undefined,
        ),
      );
  }
}

export const labImageRepository = new LabImageRepository();
