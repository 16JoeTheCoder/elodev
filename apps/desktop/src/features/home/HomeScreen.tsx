import { PROVISIONAL_SOLVES, type UserRatingState } from "@elodev/contracts";

export interface HomeScreenProps {
  lastProblemTitle: string | null;
  rating: UserRatingState | null;
  launchToEditor: boolean;
  onResume: () => void;
  onAdaptiveGrind: () => void;
  onOpenTree: () => void;
  onToggleLaunchToEditor: (next: boolean) => void;
}

export default function HomeScreen(props: HomeScreenProps) {
  const { lastProblemTitle, rating, launchToEditor, onResume, onAdaptiveGrind, onOpenTree, onToggleLaunchToEditor } = props;
  return (
    <section className="hs" aria-label="Home">
      <div>
        <h1>Ready when you are</h1>
        {rating && (
          <>
            <p className="hs__rating">
              <b>{rating.displayElo}</b> {rating.title}
            </p>
            {rating.provisional && (
              <p className="hs__provisional">
                The ? means your rating is provisional: it settles after {PROVISIONAL_SOLVES} solves near the chosen
                level
                {rating.provisionalSolvesLeft > 0 ? ` (${rating.provisionalSolvesLeft} left)` : ""}.
              </p>
            )}
          </>
        )}
      </div>
      <div className="hs__actions">
        {lastProblemTitle !== null && (
          <button type="button" className="hs__btn hs__btn--primary" onClick={onResume}>
            Continue: {lastProblemTitle}
          </button>
        )}
        <button
          type="button"
          className={`hs__btn${lastProblemTitle === null ? " hs__btn--primary" : ""}`}
          onClick={onAdaptiveGrind}
        >
          New problem
        </button>
        <button type="button" className="hs__btn" onClick={onOpenTree}>
          Skill tree
        </button>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={launchToEditor}
        className="hs__switch"
        title="When on, Elodev opens straight into the editor instead of this Home screen"
        onClick={() => onToggleLaunchToEditor(!launchToEditor)}
      >
        <span className="hs__track" aria-hidden="true" />
        <span className="hs__switch-label">Launch straight to the editor (skip Home)</span>
      </button>
    </section>
  );
}
