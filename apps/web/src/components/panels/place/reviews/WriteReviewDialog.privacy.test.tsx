import type { Review } from "@openmapx/core";
import {
  generateKeypair,
  keypairToJwk,
  publicKeyToPem,
  verifyMangroveReview,
} from "@openmapx/mangrove-client";
import {
  MangroveProvider,
  type MangroveTransport,
  type UploadReviewImagePayload,
  useKeypairStore,
} from "@openmapx/mangrove-react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANGROVE_SIGNER_STORAGE_KEYS } from "@/lib/signOutStorage";
import {
  cleanup,
  createTestQueryClient,
  fireEvent,
  render,
  screen,
  userEvent,
  waitFor,
  within,
} from "@/test";
import { saveReviewDraft } from "./reviewDraft";
import { WriteReviewDialog } from "./WriteReviewDialog";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntlWithCatalog());
vi.mock("../../../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({ data: { user: { id: "owner" }, session: { id: "session" } } }),
}));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => ({ findDataSource: () => undefined }),
}));
vi.mock("@/components/auth/AuthDialog", () => ({ AuthDialog: () => null }));

const subject = { lat: 50, lng: 6, name: "Cafe" };
const currentUser = { id: "owner", authorityId: "session", nickname: "  Alex Sample  " };
const photo = "https://files.mangrove.reviews/new";
const oldPhoto = "https://files.mangrove.reviews/old";
/** The review that the dialog edits, if any. */
let original: Review | undefined;

async function openComposer(onClose = vi.fn(), lostAnswers = 0) {
  const keys = await generateKeypair();
  const pem = await publicKeyToPem(keys.publicKey);
  const { publicJwk, privateJwk } = await keypairToJwk(keys);
  const owner = JSON.stringify([currentUser.id, currentUser.authorityId]);
  useKeypairStore.getState().bindOwner(owner);
  const state = useKeypairStore.getState();
  state.setKeypair(keys, pem, privateJwk, { owner, revision: "r1", generation: state.generation });
  const uploads: UploadReviewImagePayload[] = [];
  const reviews: Record<string, unknown>[] = [];
  const transport: MangroveTransport = {
    getKeypairEnvelope: async () => ({
      state: "ready",
      revision: "r1",
      publicJwk,
      passphraseCiphertext: null,
      recipientsCiphertext: null,
      wraps: [],
    }),
    createKeypairEnvelope: async () => ({ revision: "r1" }),
    updateKeypairWraps: async () => ({ revision: "r2" }),
    deleteKeypairEnvelope: async () => {},
    fetchPlaceReviews: async () => [],
    fetchPlaceReviewAggregate: async () => ({}),
    uploadReviewImage: async (payload) => {
      uploads.push(payload);
      if (uploads.length <= lostAnswers) throw new Error("Connection lost");
      return { src: photo, previewSrc: `${photo}#omx=private` };
    },
    submitReview: async ({ jwt }) => {
      const result = await verifyMangroveReview({ jwt, kid: pem });
      if (!result.ok) throw new Error(result.reason);
      reviews.push(result.payload);
      return { id: "published" };
    },
  };
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <MangroveProvider
        transport={transport}
        currentUser={currentUser}
        signerStorageKeys={MANGROVE_SIGNER_STORAGE_KEYS}
      >
        <WriteReviewDialog open onClose={onClose} subject={subject} initial={original} />
      </MangroveProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/public display name/i)).toHaveTextContent("Alex Sample");
  expect(screen.getByText(/public display name/i)).toHaveTextContent(/full public key/i);
  return { uploads, reviews };
}

function stubCanvas() {
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1 }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext() {
        return { drawImage() {} };
      }
      async convertToBlob() {
        return new Blob(["pixels"], { type: "image/png" });
      }
    },
  );
}

afterEach(() => {
  cleanup();
  useKeypairStore.getState().clear();
  vi.unstubAllGlobals();
});

describe("public review contributions", () => {
  it("keeps the review on Escape until discard is confirmed", async () => {
    const close = vi.fn();
    await openComposer(close);
    await userEvent.type(screen.getByRole("textbox"), "Worth a visit");
    await userEvent.keyboard("{Escape}");
    expect(close).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(await screen.findByRole("textbox")).toHaveValue("Worth a visit");
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps each selection local until confirmed and uses a generic name for the re-encoded photo", async () => {
    stubCanvas();
    const { uploads, reviews } = await openComposer();
    const file = new File(["pixels and EXIF"], "Alex-on-holiday.png", { type: "image/png" });
    const picker = screen.getByLabelText(/Add photos/i);
    await userEvent.upload(picker, file);
    expect(uploads).toEqual([]);
    const confirm = screen.getByRole("dialog", { name: /upload 1 photo/i });
    expect(confirm).toHaveTextContent(/Mangrove/i);
    expect(confirm).toHaveTextContent(/public/i);
    await userEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(uploads).toEqual([]);

    await userEvent.upload(picker, file);
    await userEvent.click(screen.getByRole("button", { name: /upload publicly/i }));
    await screen.findByRole("button", { name: /remove photo/i });
    expect(uploads).toEqual([
      { dataUrl: "data:image/png;base64,cGl4ZWxz", filename: "upload.png" },
    ]);
    expect(reviews).toEqual([]);
    await userEvent.type(screen.getByRole("textbox"), "Great!");
    await userEvent.click(screen.getByRole("checkbox", { name: /Terms of Service/i }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Privacy Policy/i }));
    const publish = screen.getByRole("button", { name: /Publish review/i });
    expect(publish).toBeDisabled();
    const permission = screen.getByRole("checkbox", { name: /publish.*Alex Sample/i });
    await userEvent.click(permission);
    expect(publish).toBeEnabled();
    await userEvent.click(screen.getByRole("radio", { name: "CC-BY-SA-4.0" }));
    expect(permission).not.toBeChecked();
    expect(publish).toBeDisabled();
    await userEvent.click(permission);
    await userEvent.click(publish);
    await waitFor(() => expect(reviews).toHaveLength(1));
    expect(reviews[0]?.images).toEqual([{ src: photo }]);
    expect(reviews[0]?.metadata).toMatchObject({
      nickname: "Alex Sample",
      license: "CC-BY-SA-4.0",
    });
  });

  it("adds the other photos when some fail and says that a sent one may be public", async () => {
    stubCanvas();
    const { uploads } = await openComposer(undefined, 1);
    const large = new File(["pixels"], "panorama.png", { type: "image/png" });
    Object.defineProperty(large, "size", { value: 6 * 1024 * 1024 });
    const sent = new File(["pixels"], "door.png", { type: "image/png" });
    const added = new File(["pixels"], "menu.png", { type: "image/png" });
    await userEvent.upload(screen.getByLabelText(/Add photos/i), [large, sent, added]);
    await userEvent.click(screen.getByRole("button", { name: /upload publicly/i }));

    await screen.findByRole("button", { name: /remove photo/i });
    expect(uploads).toHaveLength(2);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn’t add these photos to your review: panorama.png, door.png. If a photo was already being sent, it may be public.",
    );
  });

  it("never republishes a filename from a restored draft", async () => {
    saveReviewDraft(sessionStorage, JSON.stringify(["owner", "session", subject, null]), {
      stars: 4,
      opinion: "Review",
      images: [{ src: oldPhoto, label: "Alex-at-home.jpg" }],
      experience: null,
      isAffiliated: false,
      license: "CC-BY-4.0",
    });
    const { reviews } = await openComposer();
    expect(screen.getByRole("textbox")).toHaveValue("Review");
    for (const name of [/Terms of Service/i, /Privacy Policy/i, /publish.*Alex Sample/i]) {
      const checkbox = screen.getByRole("checkbox", { name });
      expect(checkbox).not.toBeChecked();
      await userEvent.click(checkbox);
    }
    await userEvent.click(screen.getByRole("button", { name: /Publish review/i }));
    await waitFor(() => expect(reviews).toHaveLength(1));
    expect(reviews[0]?.images).toEqual([{ src: oldPhoto }]);
  });

  describe("an edited review", () => {
    const edit = (rating: number, stars: number) => {
      original = {
        id: "original",
        source: "mangrove",
        subject,
        rating,
        stars,
        opinion: "Good",
        author: { kid: "author" },
        createdAt: "2026-12-01T00:00:00.000Z",
        contributors: [],
      };
      return openComposer();
    };
    const publish = async () => {
      for (const name of [/Terms of Service/i, /Privacy Policy/i, /publish.*Alex Sample/i])
        await userEvent.click(screen.getByRole("checkbox", { name }));
      await userEvent.click(screen.getByRole("button", { name: /Publish review/i }));
    };
    afterEach(() => {
      original = undefined;
    });

    it.each([
      [0, 1],
      [25, 2],
      [63, 3.52],
      [75, 4],
      [80, 4],
    ])("keeps a published rating of %i when only the text changes", async (rating, stars) => {
      const { reviews } = await edit(rating, stars);
      await userEvent.type(screen.getByRole("textbox"), " coffee");
      await publish();
      await waitFor(() => expect(reviews).toHaveLength(1));
      expect(reviews[0]).toMatchObject({ action: "edit", opinion: "Good coffee", rating });
    });

    it("publishes the stars the author chooses instead", async () => {
      const { reviews } = await edit(63, 3.52);
      // Without a layout, a pointer would hover over no star at all.
      fireEvent.click(screen.getByRole("radio", { name: "2 Stars" }));
      await publish();
      await waitFor(() => expect(reviews).toHaveLength(1));
      expect(reviews[0]).toMatchObject({ opinion: "Good", rating: 40 });
    });

    it("keeps the draft and the rating while the author signs in again", async () => {
      saveReviewDraft(sessionStorage, JSON.stringify(["owner", "session", subject, "original"]), {
        stars: 3.52,
        opinion: "Good coffee",
        images: [],
        experience: null,
        isAffiliated: false,
        license: "CC-BY-4.0",
      });
      const { reviews } = await edit(63, 3.52);
      expect(screen.getByRole("textbox")).toHaveValue("Good coffee");
      await publish();
      await waitFor(() => expect(reviews).toHaveLength(1));
      expect(reviews[0]).toMatchObject({ opinion: "Good coffee", rating: 63 });
    });
  });
});
