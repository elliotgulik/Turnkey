// Keep the reserved attachment UUID across upload failures and retries.
// Both upload methods are documented by ServiceM8's Job Diary attachment guide.
export async function uploadQuoteAttachment({request, uuid, jobUuid, filename, pdf}) {
  if (!pdf?.byteLength) throw new Error('The quote PDF is empty. Save the quote again.');
  const path = `/attachment/${uuid}.json`;
  async function read() {
    let row;
    try { row = (await request(path)).data; }
    catch (error) { if (error.status === 404) return null; throw error; }
    if (row?.related_object !== 'job' || row?.related_object_uuid !== jobUuid)
      throw new Error('ServiceM8 attachment belongs to a different job. Review its mapping before retrying.');
    return row;
  }
  let existing = await read();
  if (Number(existing?.active) === 1) return;
  if (!existing) {
    const form = new FormData();
    for (const [key,value] of Object.entries({uuid,related_object:'job',related_object_uuid:jobUuid,attachment_name:filename,attachment_source:'QUOTE',file_type:'.pdf'})) form.set(key,value);
    form.set('file',new Blob([pdf],{type:'application/pdf'}),filename);
    try { await request('/attachment.json',{method:'POST',body:form}); return; }
    catch (error) {
      // Other failures (auth, rate limits, timeouts) retain normal worker retries.
      if (![400,409].includes(error.status)) throw error;
      existing = await read();
      if (Number(existing?.active) === 1) return;
      if (!existing) {
        if (error.status === 409) throw error;
        try {
          await request('/attachment.json',{method:'POST',body:{uuid,related_object:'job',related_object_uuid:jobUuid,attachment_name:filename,attachment_source:'QUOTE',file_type:'.pdf'}});
        } catch (creationError) { if (creationError.status !== 409) throw creationError; }
        existing = await read();
        if (!existing) throw new Error('ServiceM8 could not create the quote attachment. Retry the saved quote.');
        if (Number(existing.active) === 1) return;
      }
    }
  }
  // Resume an inactive, pending upload using the same verified job/attachment.
  await request(`/attachment/${uuid}.file`,{method:'POST',body:pdf});
}
