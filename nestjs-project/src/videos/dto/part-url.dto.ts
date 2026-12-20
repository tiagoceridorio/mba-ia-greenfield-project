import { ApiProperty } from '@nestjs/swagger';

/** Response of `POST /videos/:id/part-urls`: a presigned `PUT` for one part. */
export class PartUrlDto {
  @ApiProperty({ type: 'integer', example: 1 })
  part_number: number;

  @ApiProperty({
    description: 'Presigned PUT URL on the public storage endpoint',
  })
  url: string;

  @ApiProperty({
    type: 'integer',
    description: 'Exact byte size the part must have',
    example: 67108864,
  })
  content_length: number;

  @ApiProperty({
    type: 'integer',
    description: 'Seconds until the URL expires',
    example: 900,
  })
  expires_in: number;
}
