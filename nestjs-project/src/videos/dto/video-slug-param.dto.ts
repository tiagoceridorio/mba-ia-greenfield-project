import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';
import { VIDEO_SLUG_PATTERN } from '../videos.constants';

/** Route params of `/videos/:slug`. */
export class VideoSlugParamDto {
  // Explicit `@ApiProperty` so the path parameter is documented with its
  // pattern even where the Swagger CLI plugin does not run (ts-node export).
  @ApiProperty({ pattern: VIDEO_SLUG_PATTERN.source, example: 'dQw4w9WgXcQ' })
  @Matches(VIDEO_SLUG_PATTERN)
  slug: string;
}
