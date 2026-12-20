import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CreatePartUrlDto } from './dto/create-part-url.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { PartUrlDto } from './dto/part-url.dto';
import { VideoSlugParamDto } from './dto/video-slug-param.dto';
import { VideoStatusDto } from './dto/video-status.dto';
import { VideoUploadSessionDto } from './dto/video-upload-session.dto';
import { VideoDto } from './dto/video.dto';
import { VideosService } from './videos.service';

/** Error response documented with the shared envelope. */
function ApiErrorResponse(status: number, description: string) {
  return ApiResponse({
    status,
    description,
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  });
}

const UNAUTHORIZED_DESCRIPTION = 'Missing or invalid access token';
const VIDEO_NOT_FOUND_DESCRIPTION =
  'VIDEO_NOT_FOUND — video does not exist or belongs to another channel';
const INVALID_VIDEO_STATE_DESCRIPTION =
  'INVALID_VIDEO_STATE — video is not in `rascunho` or has no open upload';

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Creates the video as a draft in the caller channel and opens a multipart upload in the storage. The client then uploads each part directly to the storage.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created and upload opened',
    type: VideoUploadSessionDto,
  })
  @ApiErrorResponse(
    400,
    'VALIDATION_ERROR — invalid filename, size_bytes or mime_type',
  )
  @ApiErrorResponse(401, UNAUTHORIZED_DESCRIPTION)
  @ApiErrorResponse(
    404,
    'CHANNEL_NOT_FOUND — the authenticated user has no channel',
  )
  async create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDto,
  ): Promise<VideoUploadSessionDto> {
    return this.videosService.createDraft(user.sub, dto);
  }

  @Post(':id/part-urls')
  @ApiOperation({
    summary: 'Sign the upload URL of one part',
    description:
      'Returns a presigned PUT URL on the public storage endpoint, signed with the exact Content-Length the part must have.',
  })
  @ApiResponse({
    status: 201,
    description: 'Part URL signed',
    type: PartUrlDto,
  })
  @ApiErrorResponse(
    400,
    'VALIDATION_ERROR — invalid id or part_number; INVALID_PART_NUMBER — part_number above the video part_count',
  )
  @ApiErrorResponse(401, UNAUTHORIZED_DESCRIPTION)
  @ApiErrorResponse(404, VIDEO_NOT_FOUND_DESCRIPTION)
  @ApiErrorResponse(409, INVALID_VIDEO_STATE_DESCRIPTION)
  async signPart(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreatePartUrlDto,
  ): Promise<PartUrlDto> {
    return this.videosService.signPart(user.sub, id, dto.part_number);
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete the upload',
    description:
      'Closes the multipart upload from the parts found in the storage, checks the real size and sends the video to processing.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload completed; video is processing',
    type: VideoStatusDto,
  })
  @ApiErrorResponse(400, 'VALIDATION_ERROR — invalid id')
  @ApiErrorResponse(401, UNAUTHORIZED_DESCRIPTION)
  @ApiErrorResponse(404, VIDEO_NOT_FOUND_DESCRIPTION)
  @ApiErrorResponse(
    409,
    'INVALID_VIDEO_STATE — video is not waiting for an upload; UPLOAD_INCOMPLETE — missing parts or a part with a size different from the signed one',
  )
  @ApiErrorResponse(
    422,
    'UPLOAD_SIZE_MISMATCH — stored size differs from the declared size; the video goes to `erro`',
  )
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<VideoStatusDto> {
    const video = await this.videosService.completeUpload(user.sub, id);
    return VideoStatusDto.fromEntity(video);
  }

  @Delete(':id/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Cancel the upload',
    description: 'Aborts the multipart upload and removes the draft.',
  })
  @ApiResponse({ status: 204, description: 'Upload cancelled' })
  @ApiErrorResponse(400, 'VALIDATION_ERROR — invalid id')
  @ApiErrorResponse(401, UNAUTHORIZED_DESCRIPTION)
  @ApiErrorResponse(404, VIDEO_NOT_FOUND_DESCRIPTION)
  @ApiErrorResponse(409, INVALID_VIDEO_STATE_DESCRIPTION)
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, id);
  }

  @Get(':slug')
  @ApiOperation({
    summary: 'Get a video',
    description:
      'Returns the state and metadata of a video of the caller channel.',
  })
  @ApiResponse({ status: 200, description: 'Video found', type: VideoDto })
  @ApiErrorResponse(400, 'VALIDATION_ERROR — slug out of the expected format')
  @ApiErrorResponse(401, UNAUTHORIZED_DESCRIPTION)
  @ApiErrorResponse(404, VIDEO_NOT_FOUND_DESCRIPTION)
  async findOne(
    @CurrentUser() user: JwtPayload,
    @Param() { slug }: VideoSlugParamDto,
  ): Promise<VideoDto> {
    const video = await this.videosService.findBySlugForOwner(user.sub, slug);
    return VideoDto.fromEntity(video);
  }
}
