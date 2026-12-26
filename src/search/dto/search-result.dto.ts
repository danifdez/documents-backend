export interface SearchResultDto {
  id: number;
  name: string;
  score: number;
  collection:
    | 'projects'
    | 'docs'
    | 'resources'
    | 'canvases'
    | 'notes'
    | 'events'
    | 'knowledge'
    | 'entities'
    | 'datasets';
  projectId?: number;
  highlightedName?: string;
  highlightedContent?: string;
  highlightedTitle?: string;
}
