import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsInt,
  IsUUID,
  MaxLength,
  Min,
  Max,
} from 'class-validator';

export class AskQuestionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10000)
  question: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  projectId?: number;

  @IsUUID('4')
  @IsOptional()
  requestId?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500000)
  context?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsNumber()
  @Min(-1)
  @Max(1)
  scoreThreshold?: number;
}

export class SummarizeDto {
  @IsString()
  @IsNotEmpty()
  targetLanguage: string;

  @IsNumber()
  @IsOptional()
  resourceId?: number;

  @IsString()
  @IsOptional()
  text?: string;

  @IsNumber()
  @IsOptional()
  targetDocId?: number;

  @IsString()
  @IsOptional()
  sourceLanguage?: string;

  @IsString()
  @IsOptional()
  type?: string;
}

export class TranslateDto {
  @IsString()
  @IsNotEmpty()
  targetLanguage: string;

  @IsNumber()
  @IsNotEmpty()
  resourceId: number;
}

export class ExtractEntitiesDto {
  @IsNumber()
  @IsNotEmpty()
  resourceId: number;
}

export class ExtractDatesDto {
  @IsNumber()
  @IsNotEmpty()
  resourceId: number;

  @IsString()
  @IsOptional()
  sourceLanguage?: string;
}

export class KeyPointsDto {
  @IsNumber()
  @IsNotEmpty()
  resourceId: number;

  @IsString()
  @IsOptional()
  targetLanguage?: string;
}

export class KeywordsDto {
  @IsNumber()
  @IsNotEmpty()
  resourceId: number;

  @IsString()
  @IsOptional()
  targetLanguage?: string;
}

export class SemanticSearchDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10000)
  query: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  projectId?: number;

  @IsUUID('4')
  @IsOptional()
  requestId?: string;

  @IsInt()
  @IsOptional()
  @Min(1)
  @Max(20)
  limit?: number;

  @IsOptional()
  @IsNumber()
  @Min(-1)
  @Max(1)
  scoreThreshold?: number;
}
