import { IsInt, Min } from 'class-validator';

export class CreatePartUrlDto {
  /** 1-based part number; above the video's `part_count` is `INVALID_PART_NUMBER`. */
  @IsInt()
  @Min(1)
  part_number: number;
}
