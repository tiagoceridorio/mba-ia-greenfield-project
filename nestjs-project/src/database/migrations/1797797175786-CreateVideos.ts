import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateVideos1797797175786 implements MigrationInterface {
  name = 'CreateVideos1797797175786';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."videos_status_enum" AS ENUM('rascunho', 'processando', 'pronto', 'erro')`,
    );
    await queryRunner.query(
      `CREATE TABLE "videos" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "channel_id" uuid NOT NULL, "slug" character varying(11) NOT NULL, "status" "public"."videos_status_enum" NOT NULL DEFAULT 'rascunho', "original_filename" character varying(255) NOT NULL, "declared_size_bytes" bigint NOT NULL, "upload_id" character varying(1024), "original_key" character varying(255) NOT NULL, "playback_key" character varying(255), "thumbnail_key" character varying(255), "duration_seconds" double precision, "width" integer, "height" integer, "video_codec" character varying(32), "audio_codec" character varying(32), "container_format" character varying(64), "bitrate" integer, "size_bytes" bigint, "mime_type" character varying(100), "playback_compatible" boolean, "failure_reason" character varying(255), "processing_started_at" TIMESTAMP WITH TIME ZONE, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_5dbcc1ee100f853490582eccc71" UNIQUE ("slug"), CONSTRAINT "CHK_videos_declared_size_bytes" CHECK ("declared_size_bytes" > 0 AND "declared_size_bytes" <= 10737418240), CONSTRAINT "PK_e4c86c0cf95aff16e9fb8220f6b" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_channel_id" ON "videos" ("channel_id") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_pending_upload_created_at" ON "videos" ("created_at") WHERE "upload_id" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_status_processing_started_at" ON "videos" ("status", "processing_started_at") `,
    );
    await queryRunner.query(
      `ALTER TABLE "videos" ADD CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" DROP CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_videos_status_processing_started_at"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_videos_pending_upload_created_at"`,
    );
    await queryRunner.query(`DROP INDEX "public"."IDX_videos_channel_id"`);
    await queryRunner.query(`DROP TABLE "videos"`);
    await queryRunner.query(`DROP TYPE "public"."videos_status_enum"`);
  }
}
