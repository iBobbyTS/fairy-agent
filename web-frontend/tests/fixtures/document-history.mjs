// These browser edits happen in quick succession, with one writer per document.
// Keep every save addressable even when only the latest save in a version is listed.
export function documentHistory(initial, editor) {
  const saves = [{...initial, versionId: initial.revisionId, createdBy: 'user'}];
  return {
    save({editSessionId, saveKind, title, markdown}, revisionId, updatedAt, restoredFrom = null) {
      const last = saves.at(-1);
      const versionId = editor && editor === editSessionId ? last.versionId : revisionId;
      editor = saveKind === 'auto' ? editSessionId : undefined;
      const next = {...last, versionId, revisionId, title, markdown, updatedAt, restoredFrom};
      saves.push(next);
      return next;
    },
    read(revisionId) {
      return revisionId ? saves.find(save => save.revisionId === revisionId) : saves.at(-1);
    },
    revisions(versionId) {
      const items = [];
      for (const save of saves) {
        if (versionId && save.versionId !== versionId) continue;
        const {revisionId, title, updatedAt: createdAt, createdBy} = save;
        const point = {revisionId, versionId: save.versionId, title, createdAt, createdBy, restoredFrom: save.restoredFrom ?? null};
        const group = items.at(-1);
        if (!versionId && group?.versionId === save.versionId) {
          Object.assign(group, point);
          group.saveCount++;
        } else {
          items.push({...point, startedAt: createdAt, saveCount: 1});
        }
      }
      return items.reverse();
    },
  };
}
