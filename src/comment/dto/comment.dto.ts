import {
  IsBoolean,
  IsInt,
  Min,
  Matches,
  IsString,
  IsOptional,
  IsNumber,
} from 'class-validator';

export class CommentReplyDto {
  @IsString()
  @Matches(/\S/)
  content: string;
}
export class ResolutionDto {
  @IsBoolean()
  resolved: boolean;
}
export class CreateCommentDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  sourcePage?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  sourceTime?: number;
  @IsString()
  content: string;

  @IsString()
  @IsOptional()
  quote?: string;

  @IsString()
  @IsOptional()
  prefix?: string;

  @IsString()
  @IsOptional()
  suffix?: string;

  @IsNumber()
  @IsOptional()
  position?: number;

  @IsNumber()
  @IsOptional()
  doc?: number;

  @IsNumber()
  @IsOptional()
  resource?: number;
}

export class UpdateCommentDto {
  @IsString()
  @IsOptional()
  content?: string;

  @IsString()
  @IsOptional()
  quote?: string;

  @IsString()
  @IsOptional()
  prefix?: string;

  @IsString()
  @IsOptional()
  suffix?: string;

  @IsNumber()
  @IsOptional()
  position?: number;
}
