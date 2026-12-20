import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
  type ValueTransformer,
} from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';

export enum VideoStatus {
  RASCUNHO = 'rascunho',
  PROCESSANDO = 'processando',
  PRONTO = 'pronto',
  ERRO = 'erro',
}

/** 10GB, the upload ceiling. */
export const MAX_VIDEO_SIZE_BYTES = 10737418240;

/**
 * The `pg` driver returns `bigint` as `string` to avoid precision loss. Sizes
 * here never exceed 10GB, which is far below `Number.MAX_SAFE_INTEGER`.
 */
const bigintToNumber: ValueTransformer = {
  to: (value: number | null | undefined) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
};

@Entity('videos')
@Check(
  'CHK_videos_declared_size_bytes',
  `"declared_size_bytes" > 0 AND "declared_size_bytes" <= ${MAX_VIDEO_SIZE_BYTES}`,
)
@Index('IDX_videos_status_processing_started_at', [
  'status',
  'processing_started_at',
])
@Index('IDX_videos_pending_upload_created_at', ['created_at'], {
  where: '"upload_id" IS NOT NULL',
})
export class Video {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index('IDX_videos_channel_id')
  @Column({ type: 'uuid' })
  channel_id: string;

  @Column({ type: 'varchar', length: 11, unique: true })
  slug: string;

  // The DB type is `videos_status_enum`, TypeORM's default name. Setting
  // `enumName` to that same value makes schema diffs report a false change.
  @Column({ type: 'enum', enum: VideoStatus, default: VideoStatus.RASCUNHO })
  status: VideoStatus;

  @Column({ type: 'varchar', length: 255 })
  original_filename: string;

  @Column({ type: 'bigint', transformer: bigintToNumber })
  declared_size_bytes: number;

  @Column({ type: 'varchar', length: 1024, nullable: true })
  upload_id: string | null;

  @Column({ type: 'varchar', length: 255 })
  original_key: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  playback_key: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  thumbnail_key: string | null;

  @Column({ type: 'double precision', nullable: true })
  duration_seconds: number | null;

  @Column({ type: 'integer', nullable: true })
  width: number | null;

  @Column({ type: 'integer', nullable: true })
  height: number | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  video_codec: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  audio_codec: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  container_format: string | null;

  @Column({ type: 'integer', nullable: true })
  bitrate: number | null;

  @Column({ type: 'bigint', nullable: true, transformer: bigintToNumber })
  size_bytes: number | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  mime_type: string | null;

  @Column({ type: 'boolean', nullable: true })
  playback_compatible: boolean | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  failure_reason: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  processing_started_at: Date | null;

  /**
   * Owner of the current processing run: each run claims the video with a new
   * UUID and only the holder may set `pronto`/`erro` (BullMQ is at-least-once).
   */
  @Column({ type: 'uuid', nullable: true, select: false })
  processing_token: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  created_at: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updated_at: Date;

  @ManyToOne(() => Channel, { onDelete: 'CASCADE', nullable: false })
  @JoinColumn({ name: 'channel_id' })
  channel: Channel;
}
