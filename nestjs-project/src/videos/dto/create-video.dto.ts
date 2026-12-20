import { IsInt, IsString, Length, Matches, Max, Min } from 'class-validator';
import { MAX_VIDEO_SIZE_BYTES } from '../entities/video.entity';

export class CreateVideoDto {
  /** Original file name, used later in the download `Content-Disposition`. */
  @IsString()
  @Length(1, 255)
  filename: string;

  /** Declared file size in bytes (up to 10GB); fixes the number of parts. */
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_SIZE_BYTES)
  size_bytes: number;

  /** MIME type of the file; must start with `video/`. */
  @IsString()
  @Matches(/^video\//)
  mime_type: string;
}
