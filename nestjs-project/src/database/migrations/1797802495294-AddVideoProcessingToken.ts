import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ownership of a processing run (review fix, phase 03): the worker claims the
 * video with a fresh UUID and only the holder may set `pronto`/`erro`.
 * `IF [NOT] EXISTS` because integration suites synchronize the shared schema.
 */
export class AddVideoProcessingToken1797802495294 implements MigrationInterface {
  name = 'AddVideoProcessingToken1797802495294';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "processing_token" uuid`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" DROP COLUMN IF EXISTS "processing_token"`,
    );
  }
}
