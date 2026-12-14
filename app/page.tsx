// app/page.tsx
import Image from "next/image";
import RegisteredProducerCount from "./components/RegisteredProducerCount";
import privateIcon from "../public/icons/battle-private.png";
import joinIcon from "../public/icons/battle-join.png";
import rankedIcon from "../public/icons/battle-ranked.png";

export default function HomePage() {
  return (
    <section className="fl-game-home" aria-labelledby="fl-game-title">
      <div className="fl-game-menu">
        <header className="fl-game-heading">
          <h1 id="fl-game-title">Make beats. <span>Battle friends.</span></h1>
        </header>

        <nav className="fl-game-modes" aria-label="Battle modes">
          <a className="fl-game-mode fl-game-mode-host" href="/battles?mode=private">
            <span className="fl-game-icon fl-game-icon-frame" aria-hidden="true">
              <span className="fl-game-icon-crop fl-game-icon-crop-private">
                <Image src={privateIcon} alt="" width={80} height={80} unoptimized />
              </span>
            </span>
            <span className="fl-game-mode-copy">
              <strong>Create lobby</strong>
              <span>Play with friends</span>
            </span>
            <span className="fl-game-arrow" aria-hidden="true" />
          </a>

          <a className="fl-game-mode" href="/battles?mode=join">
            <span className="fl-game-icon fl-game-icon-frame" aria-hidden="true">
              <span className="fl-game-icon-crop fl-game-icon-crop-join">
                <Image src={joinIcon} alt="" width={64} height={64} unoptimized />
              </span>
            </span>
            <span className="fl-game-mode-copy">
              <strong>Join lobby</strong>
              <span>Enter a code or link</span>
            </span>
            <span className="fl-game-arrow" aria-hidden="true" />
          </a>

          <a className="fl-game-mode fl-game-mode-ranked" href="/battles?mode=ranked">
            <Image src={rankedIcon} alt="" width={64} height={64} className="fl-game-icon" unoptimized />
            <span className="fl-game-mode-copy">
              <strong>Ranked play</strong>
              <span>Climb the leaderboard</span>
            </span>
            <span className="fl-game-arrow" aria-hidden="true" />
          </a>
        </nav>

        <p className="fl-home-community">
          <span className="fl-community-dot" aria-hidden="true" />
          <span>Join <RegisteredProducerCount className="fl-community-number" suffix="+" /> producers</span>
        </p>
      </div>
    </section>
  );
}
