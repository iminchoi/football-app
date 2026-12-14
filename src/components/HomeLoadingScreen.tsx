/** Full-screen loading state: streamed while today's list loads, and shown instead of the preview when that load fails. */
export default function HomeLoadingScreen() {
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-[#F6F8F7]">
      <div className="flex flex-col items-center gap-2.5">
        <div className="h-7 w-7 animate-spin rounded-full border-2 border-[#00985F] border-t-transparent" />
        <p className="text-[13px] font-bold text-[#475569]">
          PitchTrade 불러오는 중...
        </p>
      </div>
    </div>
  );
}
